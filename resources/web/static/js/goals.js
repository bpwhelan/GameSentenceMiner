// Goals Page JavaScript
// Dependencies: shared.js (provides utility functions like showElement, hideElement, escapeHtml)

// ================================
// Constants
// ================================
const ALLOWED_METRIC_TYPES = [
    'hours',
    'characters',
    'games',
    'cards',
    'mature_cards',
    'hours_static',
    'characters_static',
    'cards_static',
    /* 'anki_backlog', */
    'finish_game',
    'custom'
];

// Metric types that can optionally be tied to a single game (via the
// "Track only a specific game" toggle). finish_game is always game-scoped and
// is handled separately; games/mature_cards/custom can't be game-scoped.
const GAME_SCOPEABLE_METRIC_TYPES = [
    'hours',
    'characters',
    'cards',
    'hours_static',
    'characters_static',
    'cards_static'
];

const MEDIA_TYPES = [
    { value: 'ALL', label: 'All Media Types' },
    { value: 'Anime', label: 'Anime' },
    { value: 'Manga', label: 'Manga' },
    { value: 'Light Novel', label: 'Light Novel' },
    { value: 'Web Novel', label: 'Web Novel' },
    { value: 'Book', label: 'Book' },
    { value: 'Game', label: 'Game' },
    { value: 'Visual Novel', label: 'Visual Novel' }
];

// ================================
// Goals Data Manager - Centralized API Interface
// ================================
const GoalsDataManager = {
    // In-memory cache (no localStorage)
    _cache: null,
    _fetchPromise: null,
    _dashboardCache: null,
    _dashboardPromise: null,

    hydrateCurrentCache(payload) {
        if (!payload || typeof payload !== 'object') {
            return null;
        }

        if (!Array.isArray(payload.current_goals) || typeof payload.goals_settings !== 'object') {
            return null;
        }

        this._cache = {
            current_goals: payload.current_goals,
            goals_settings: payload.goals_settings || {},
            last_updated: payload.last_updated || Date.now()
        };

        return this._cache;
    },

    invalidateDashboard() {
        this._dashboardCache = null;
        this._dashboardPromise = null;
    },
    
    // Fetch current goals and settings from database
    async fetchCurrent() {
        if (this._cache) {
            return this._cache;
        }

        if (this._fetchPromise) {
            return this._fetchPromise;
        }

        this._fetchPromise = (async () => {
            try {
                const response = await fetch('/api/goals/current', {
                    headers: GoalsUtils.getHeadersWithTimezone()
                });
                
                if (!response.ok) {
                    throw new Error('Failed to fetch current goals');
                }
                
                const payload = await response.json();
                const hydrated = this.hydrateCurrentCache(payload) || payload;
                console.log('Fetched current goals from database:', hydrated);
                return hydrated;
            } catch (error) {
                console.error('Error fetching current goals:', error);
                // Return default structure on error
                this._cache = {
                    current_goals: [],
                    goals_settings: {
                        easyDays: {
                            monday: 100, tuesday: 100, wednesday: 100, thursday: 100,
                            friday: 100, saturday: 100, sunday: 100
                        },
                        ankiConnect: { deckName: '' },
                        customCheckboxes: {}
                    },
                    last_updated: Date.now()
                };
                return this._cache;
            } finally {
                this._fetchPromise = null;
            }
        })();

        return this._fetchPromise;
    },

    async fetchDashboard(force = false) {
        if (!force && this._dashboardCache) {
            return this._dashboardCache;
        }

        if (!force && this._dashboardPromise) {
            return this._dashboardPromise;
        }

        this._dashboardPromise = (async () => {
            try {
                const response = await fetch('/api/goals/dashboard', {
                    headers: GoalsUtils.getHeadersWithTimezone()
                });

                if (!response.ok) {
                    throw new Error('Failed to fetch goals dashboard');
                }

                const payload = await response.json();
                this.hydrateCurrentCache(payload);
                this._dashboardCache = payload;
                console.log('Fetched goals dashboard from database:', this._dashboardCache);
                return this._dashboardCache;
            } finally {
                this._dashboardPromise = null;
            }
        })();

        return this._dashboardPromise;
    },
    
    // Update goals in database
    async updateGoals(goals) {
        try {
            const response = await fetch('/api/goals/update', {
                method: 'POST',
                headers: GoalsUtils.getHeadersWithTimezone(),
                body: JSON.stringify({ current_goals: goals })
            });
            
            if (!response.ok) {
                throw new Error('Failed to update goals');
            }
            
            const result = await response.json();
            if (this._cache) {
                this._cache.current_goals = goals;
                this._cache.last_updated = result.last_updated;
            }
            this.invalidateDashboard();
            
            console.log('Updated goals in database');
            return result;
        } catch (error) {
            console.error('Error updating goals:', error);
            throw error;
        }
    },
    
    // Update settings in database
    async updateSettings(settings) {
        try {
            const response = await fetch('/api/goals/update', {
                method: 'POST',
                headers: GoalsUtils.getHeadersWithTimezone(),
                body: JSON.stringify({ goals_settings: settings })
            });
            
            if (!response.ok) {
                throw new Error('Failed to update settings');
            }
            
            const result = await response.json();
            if (this._cache) {
                this._cache.goals_settings = settings;
                this._cache.last_updated = result.last_updated;
            }
            this.invalidateDashboard();
            
            console.log('Updated settings in database');
            return result;
        } catch (error) {
            console.error('Error updating settings:', error);
            throw error;
        }
    },
    
    // Update partial settings (merges with existing)
    async updatePartialSettings(partialSettings) {
        try {
            const response = await fetch('/api/goals/update', {
                method: 'POST',
                headers: GoalsUtils.getHeadersWithTimezone(),
                body: JSON.stringify({ partial_settings: partialSettings })
            });
            
            if (!response.ok) {
                throw new Error('Failed to update partial settings');
            }
            
            const result = await response.json();
            if (this._cache && this._cache.goals_settings) {
                // Merge partial settings into cache
                for (const [key, value] of Object.entries(partialSettings)) {
                    if (typeof value === 'object' && !Array.isArray(value)) {
                        this._cache.goals_settings[key] = { ...this._cache.goals_settings[key], ...value };
                    } else {
                        this._cache.goals_settings[key] = value;
                    }
                }
                this._cache.last_updated = result.last_updated;
            }
            this.invalidateDashboard();
            
            console.log('Updated partial settings in database');
            return result;
        } catch (error) {
            console.error('Error updating partial settings:', error);
            throw error;
        }
    },
    
    // Get cached data
    getCached() {
        return this._cache;
    },

    getDashboardCached() {
        return this._dashboardCache;
    }
};

// ================================
// Shared Utility Functions
// ================================
const GoalsUtils = {
    // Get user's timezone
    getUserTimezone() {
        try {
            return Intl.DateTimeFormat().resolvedOptions().timeZone;
        } catch (e) {
            console.warn('Could not detect timezone, defaulting to UTC:', e);
            return 'UTC';
        }
    },

    // Get headers with timezone for API requests
    getHeadersWithTimezone() {
        return {
            'Content-Type': 'application/json',
            'X-Timezone': this.getUserTimezone()
        };
    },

    // Format date as YYYY-MM-DD
    formatDateString(date) {
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    },

    // Get today's date string
    getTodayDateString() {
        return this.formatDateString(new Date());
    },

    // Metric labels mapping
    getMetricLabels() {
        return {
            'hours': 'Hours',
            'characters': 'Characters',
            'games': 'Games',
            'cards': 'Cards Mined',
            'mature_cards': 'Mature Anki Cards',
            'hours_static': 'Hours',
            'characters_static': 'Characters',
            'cards_static': 'Cards Mined',
            'finish_game': 'Characters'
        };
    },

    // Load games for the goal game-selector, sorted by most recently played.
    // Uses /api/games-management because it returns the real game `id` (matching
    // the game_id column that game-scoped goals filter on) and per-game character
    // counts used to auto-fill the "finish a game by date" target.
    async loadGamesSortedByLastLine() {
        try {
            const response = await fetch('/api/games-management?sort=last_played');
            const data = await response.json();
            if (!response.ok || !data.games) return [];
            return data.games.map(g => ({
                id: g.id,
                name: g.title_original || g.title_romaji || g.title_english || '(unnamed)',
                // Total game length (jiten.moe) is the ideal "finish" target; fall
                // back to characters mined so far when no jiten length is linked.
                charCount: g.jiten_character_count || g.mined_character_count || 0,
                // Game's media type (e.g. "Visual Novel"); used to pre-tag finish_game goals.
                mediaType: g.type || ''
            }));
        } catch (error) {
            console.error('Failed to load games list for goals:', error);
            return [];
        }
    },

    // Capitalize first letter of a string
    capitalize(str) {
        return str.charAt(0).toUpperCase() + str.slice(1);
    },

    // Legacy dates are local calendar days; timestamps retain their UTC offset.
    parseLocalDate(dateStr) {
        if (!dateStr) return null;
        if (dateStr.includes('T')) return new Date(dateStr);
        const [year, month, day] = dateStr.split('-').map(Number);
        return new Date(year, month - 1, day); // month is 0-indexed
    },

    goalDateBoundary(value, isEnd = false) {
        const date = this.parseLocalDate(value);
        if (date && isEnd && !value.includes('T')) date.setDate(date.getDate() + 1);
        return date;
    },

    formatDateTimeInput(date) {
        return `${this.formatDateString(date)}T${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    },

    setGoalDateInput(input, value, isEnd = false) {
        const date = this.parseLocalDate(value);
        if (date && isEnd && !value.includes('T')) date.setHours(23, 59);
        input.value = date ? this.formatDateTimeInput(date) : '';
        // Keep old whole-day goals and exact offsets intact when only other fields change.
        input.dataset.savedValue = value || '';
        input.dataset.savedInput = input.value;
    },

    readGoalDateInput(input) {
        if (!input.value) return '';
        if (input.value === input.dataset.savedInput) return input.dataset.savedValue;
        const date = new Date(input.value);
        return Number.isNaN(date.getTime()) ? '' : date.toISOString();
    },

    setDateTimeShortcut(input, hours = 0, now = new Date()) {
        const date = new Date(Math.floor((now.getTime() + hours * 60 * 60 * 1000) / 60000) * 60000);
        this.setGoalDateInput(input, date.toISOString());
        input.dispatchEvent(new Event('input', { bubbles: true }));
    },

    formatGoalDate(value, options = { month: 'short', day: 'numeric', year: 'numeric' }) {
        const date = this.parseLocalDate(value);
        if (!date || Number.isNaN(date.getTime())) return 'N/A';
        return date.toLocaleString(navigator.language, {
            ...options,
            ...(value.includes('T') ? { hour: 'numeric', minute: '2-digit' } : {}),
        });
    },

    // Get goals from database (uses cache if available)
    async getGoalsWithFallback() {
        const data = GoalsDataManager.getCached() || await GoalsDataManager.fetchCurrent();
        return data.current_goals || [];
    },

    // Prepare goals settings object with easy days and AnkiConnect settings
    async prepareGoalsSettings() {
        const data = GoalsDataManager.getCached() || await GoalsDataManager.fetchCurrent();
        return data.goals_settings || {};
    },

    // Render action buttons for goal cards
    renderActionButtons(goalId) {
        return `
            <div class="custom-goal-actions" style="margin-top: 12px; display: flex; gap: 8px; justify-content: flex-end;">
                <button onclick="editCustomGoal('${goalId}')" class="goal-action-btn edit-btn" title="Edit goal">
                    ✏️ Edit
                </button>
                <button onclick="deleteCustomGoal('${goalId}')" class="goal-action-btn delete-btn" title="Delete goal">
                    🗑️ Delete
                </button>
            </div>
        `;
    }
};

// ================================
// AnkiConnect Manager Module (Database-backed)
// ================================
const AnkiConnectManager = {
    // Get default settings
    getDefaultSettings() {
        return {
            deckName: ''
        };
    },

    // Get settings from database via GoalsDataManager
    async getSettings() {
        try {
            const data = GoalsDataManager.getCached() || await GoalsDataManager.fetchCurrent();
            return data.goals_settings?.ankiConnect || this.getDefaultSettings();
        } catch (error) {
            console.error('Error reading AnkiConnect settings:', error);
            return this.getDefaultSettings();
        }
    },

    // Save settings to database via GoalsDataManager
    async saveSettings(settings) {
        try {
            await GoalsDataManager.updatePartialSettings({
                ankiConnect: settings
            });
            console.log('Saved AnkiConnect settings to database');
            return { success: true };
        } catch (error) {
            console.error('Error saving AnkiConnect settings to database:', error);
            return {
                success: false,
                error: 'Failed to save settings'
            };
        }
    }
};

// ================================
// Easy Days Manager Module (Database-backed)
// ================================
const EasyDaysManager = {
    // Get default settings (all days at 100%)
    getDefaultSettings() {
        return {
            monday: 100,
            tuesday: 100,
            wednesday: 100,
            thursday: 100,
            friday: 100,
            saturday: 100,
            sunday: 100
        };
    },

    // Get settings from database via GoalsDataManager
    async getSettings() {
        try {
            const data = GoalsDataManager.getCached() || await GoalsDataManager.fetchCurrent();
            return data.goals_settings?.easyDays || this.getDefaultSettings();
        } catch (error) {
            console.error('Error reading easy days settings:', error);
            return this.getDefaultSettings();
        }
    },

    // Save settings to database
    async saveSettings(settings) {
        try {
            await GoalsDataManager.updatePartialSettings({
                easyDays: settings
            });
            console.log('Saved easy days settings to database');
            return { success: true };
        } catch (error) {
            console.error('Error saving easy days settings to database:', error);
            return {
                success: false,
                error: 'Failed to save settings'
            };
        }
    }
};

// ================================
// Custom Goal Checkbox Manager Module (Database-backed)
// ================================
const CustomGoalCheckboxManager = {
    // Get today's date string in YYYY-MM-DD format
    getTodayDateString() {
        return GoalsUtils.getTodayDateString();
    },

    // Get all checkbox states from database
    getAll() {
        try {
            const data = GoalsDataManager.getCached();
            return data?.goals_settings?.customCheckboxes || {};
        } catch (error) {
            console.error('Error reading checkbox states from database:', error);
            return {};
        }
    },

    // Save all checkbox states to database
    async saveAll(states) {
        try {
            await GoalsDataManager.updatePartialSettings({
                customCheckboxes: states
            });
            return true;
        } catch (error) {
            console.error('Error saving checkbox states to database:', error);
            return false;
        }
    },

    // Get state for a specific goal
    getState(goalId) {
        const allStates = this.getAll();
        return allStates[goalId] || {
            completionDates: [],
            currentStreak: 0,
            longestStreak: 0,
            lastCheckedDate: null,
            lastResetDate: null
        };
    },

    // Check if goal is completed today
    isCompletedToday(goalId) {
        const state = this.getState(goalId);
        const today = this.getTodayDateString();
        return state.lastCheckedDate === today;
    },

    // Check if goal needs reset (new day)
    needsReset(goalId) {
        const state = this.getState(goalId);
        const today = this.getTodayDateString();
        return state.lastResetDate !== today;
    },

    // Reset checkbox for new day
    async resetForNewDay(goalId) {
        const allStates = this.getAll();
        const state = this.getState(goalId);
        const today = this.getTodayDateString();

        state.lastResetDate = today;
        allStates[goalId] = state;

        await this.saveAll(allStates);
        return state;
    },

    // Calculate streak from completion dates
    calculateStreak(completionDates) {
        if (!completionDates || completionDates.length === 0) {
            return 0;
        }

        // Sort dates in descending order (most recent first)
        const sortedDates = [...completionDates].sort((a, b) => b.localeCompare(a));

        // Start from the most recent completion date
        let streak = 1;
        let prevDate = GoalsUtils.parseLocalDate(sortedDates[0]);

        // Count consecutive days backwards from the most recent date
        for (let i = 1; i < sortedDates.length; i++) {
            // Calculate expected previous date
            prevDate.setDate(prevDate.getDate() - 1);
            const expectedDate = GoalsUtils.formatDateString(prevDate);

            if (sortedDates[i] === expectedDate) {
                streak++;
            } else {
                // Streak is broken, stop counting
                break;
            }
        }

        return streak;
    },

    // Mark goal as completed for today
    async markCompleted(goalId) {
        const allStates = this.getAll();
        const state = this.getState(goalId);
        const today = this.getTodayDateString();

        // Add today to completion dates if not already there
        if (!state.completionDates.includes(today)) {
            state.completionDates.push(today);
        }

        state.lastCheckedDate = today;
        state.lastResetDate = today;

        // Calculate current streak
        state.currentStreak = this.calculateStreak(state.completionDates);

        // Update longest streak if current is higher
        if (state.currentStreak > state.longestStreak) {
            state.longestStreak = state.currentStreak;
        }

        allStates[goalId] = state;
        await this.saveAll(allStates);

        return state;
    },

    // Initialize or reset all custom goals for new day
    async initializeForNewDay() {
        const allGoals = await CustomGoalsManager.getAll();
        const customGoals = allGoals.filter(g => g.metricType === 'custom');

        for (const goal of customGoals) {
            if (this.needsReset(goal.id)) {
                await this.resetForNewDay(goal.id);
            }
        }
    }
};

// ================================
// Custom Goals Manager Module (Database-backed)
// ================================
const CustomGoalsManager = {
    // Generate unique ID for goals
    generateId() {
        return 'goal_' + Date.now() + '_' + Math.random().toString(36).slice(2, 11);
    },

    // Get all custom goals from database
    async getAll() {
        try {
            const data = GoalsDataManager.getCached() || await GoalsDataManager.fetchCurrent();
            // Return a shallow copy to prevent mutation of the cached array
            return [...(data.current_goals || [])];
        } catch (error) {
            console.error('Error reading custom goals:', error);
            return [];
        }
    },

    // Get active goals (within current date or future)
    async getActive() {
        const now = new Date();

        const allGoals = await this.getAll();
        return allGoals.filter(goal => {
            // Custom and static goals are always active
            if (goal.metricType === 'custom') return true;
            if (['hours_static', 'characters_static', 'cards_static'].includes(goal.metricType)) return true;
            return GoalsUtils.goalDateBoundary(goal.endDate, true) > now;
        });
    },

    // Get goals that are currently in progress (today is within date range)
    async getInProgress() {
        const now = new Date();

        const allGoals = await this.getAll();
        return allGoals.filter(goal => {
            // Custom and static goals are always in progress
            if (goal.metricType === 'custom') return true;
            if (['hours_static', 'characters_static', 'cards_static'].includes(goal.metricType)) return true;
            return GoalsUtils.goalDateBoundary(goal.startDate) <= now && GoalsUtils.goalDateBoundary(goal.endDate, true) > now;
        });
    },

    // Get expired goals (end date has passed, excludes custom and static)
    async getExpired() {
        const now = new Date();

        const allGoals = await this.getAll();
        return allGoals.filter(goal => {
            if (goal.metricType === 'custom') return false;
            if (['hours_static', 'characters_static', 'cards_static'].includes(goal.metricType)) return false;
            return goal.endDate && GoalsUtils.goalDateBoundary(goal.endDate, true) <= now;
        });
    },

    // Save all goals to database
    async saveAll(goals) {
        try {
            await GoalsDataManager.updateGoals(goals);
            console.log('Saved custom goals to database');
            return true;
        } catch (error) {
            console.error('Error saving custom goals to database:', error);
            return false;
        }
    },

    // Create new goal
    async create(goalData) {
        const goals = await this.getAll();
        const newGoal = {
            id: this.generateId(),
            name: goalData.name,
            metricType: goalData.metricType,
            targetValue: goalData.targetValue,
            startDate: goalData.startDate || "1970-01-01",
            endDate: goalData.endDate,
            icon: goalData.icon || this.getDefaultIcon(goalData.metricType),
            mediaType: goalData.mediaType || "ALL",
            gameId: goalData.gameId || "",
            gameName: goalData.gameName || "",
            createdAt: Date.now()
        };

        goals.push(newGoal);
        await this.saveAll(goals);
        return newGoal;
    },

    // Update existing goal
    async update(id, goalData) {
        const goals = await this.getAll();
        const index = goals.findIndex(g => g.id === id);

        if (index === -1) {
            return false;
        }

        goals[index] = {
            ...goals[index],
            name: goalData.name,
            metricType: goalData.metricType,
            targetValue: goalData.targetValue,
            startDate: goalData.startDate || "1970-01-01",
            endDate: goalData.endDate,
            icon: goalData.icon || goals[index].icon,
            mediaType: goalData.mediaType || "ALL",
            gameId: goalData.gameId !== undefined ? goalData.gameId : (goals[index].gameId || ""),
            gameName: goalData.gameName !== undefined ? goalData.gameName : (goals[index].gameName || "")
        };

        return await this.saveAll(goals);
    },

    // Delete goal
    async delete(id) {
        const goals = await this.getAll();
        const filtered = goals.filter(g => g.id !== id);
        return await this.saveAll(filtered);
    },

    // Get goal by ID
    async getById(id) {
        const goals = await this.getAll();
        return goals.find(g => g.id === id);
    },

    // Get default icon for metric type
    getDefaultIcon(metricType) {
        const icons = {
            'hours': '⏱️',
            'characters': '📖',
            'games': '🎮',
            'cards': '🎴',
            'mature_cards': '📚',
            'hours_static': '⏱️',
            'characters_static': '📖',
            'cards_static': '🎴',
            'finish_game': '🏁',
            'custom': '✅'
        };
        return icons[metricType] || '🎯';
    },

    // Validate goal data
    validate(goalData) {
        const errors = [];

        if (!goalData.name || goalData.name.trim() === '') {
            errors.push('Goal name is required');
        }

        if (!goalData.metricType || !ALLOWED_METRIC_TYPES.includes(goalData.metricType)) {
            errors.push('Valid metric type is required');
        }

        const isStatic = ['hours_static', 'characters_static', 'cards_static'].includes(goalData.metricType);
        const isCustom = goalData.metricType === 'custom';

        if (isCustom) {
            // Custom goals don't need target or dates
            return errors;
        }

        // "Finish game by date" goals must be tied to a game; targetValue is the
        // game's total length (characters) used to auto-pace the daily target.
        if (goalData.metricType === 'finish_game' && !goalData.gameId) {
            errors.push('Select a game for a "finish game by date" goal');
        }

        // All other goals (regular and static) need target value
        if (!goalData.targetValue || goalData.targetValue <= 0) {
            errors.push('Target value must be greater than 0');
        }

        // Only regular goals need dates
        if (!isStatic) {
            if (!goalData.endDate) {
                errors.push('End date is required');
            }

            if (goalData.startDate && goalData.endDate) {
                const start = GoalsUtils.goalDateBoundary(goalData.startDate);
                const end = GoalsUtils.goalDateBoundary(goalData.endDate, true);
                if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
                    errors.push('End date and time must be after start date and time');
                }
            }
        }

        return errors;
    }
};

document.addEventListener('DOMContentLoaded', function () {

    // Global variable to store time format preference - synced from shared.js
    let globalUseRawHours = window.globalUseRawHours !== undefined ? window.globalUseRawHours : true;

    function applyTimeFormatPreference(goalsSettings = null) {
        const useRawHours = goalsSettings?.useRawHours;
        globalUseRawHours = useRawHours === undefined || useRawHours === null ? true : Boolean(useRawHours);
        window.globalUseRawHours = globalUseRawHours;
        updateTimeFormatCheckbox(globalUseRawHours);
    }

    // Helper function to format large numbers
    function formatGoalNumber(num) {
        if (num >= 1000000) {
            return (num / 1000000).toFixed(1) + 'M';
        } else if (num >= 1000) {
            return (num / 1000).toFixed(1) + 'K';
        }
        return num.toLocaleString();
    }

    // Helper function to format hours
    function formatHours(hours, useRawHours = false) {
        // Handle invalid values
        if (hours === null || hours === undefined || isNaN(hours)) {
            console.warn('formatHours received invalid value:', hours);
            return '0m';
        }
        
        // Ensure hours is a number
        hours = Number(hours);
        if (isNaN(hours)) {
            console.warn('formatHours could not convert to number:', hours);
            return '0m';
        }
        
        if (useRawHours) {
            // Raw hours format: compact form
            return `${Math.round(hours)}h`;
        }
        
        // Human-readable format
        if (hours < 1) {
            const minutes = Math.round(hours * 60);
            return `${minutes}m`;
        } else if (hours >= 24) {
            const days = Math.floor(hours / 24);
            const remainingHours = Math.floor(hours % 24);
            return remainingHours > 0 ? `${days}d ${remainingHours}h` : `${days}d`;
        } else {
            const h = Math.floor(hours);
            const m = Math.round((hours - h) * 60);
            return h > 0 ? `${h}h${m > 0 ? ' ' + m + 'm' : ''}` : `${m}m`;
        }
    }

    // Helper function to calculate progress for custom goal within date range using API
    async function calculateCustomGoalProgress(goal, goalsSettings = null) {
        try {
            const effectiveGoalsSettings = goalsSettings || await GoalsUtils.prepareGoalsSettings();

            const response = await fetch('/api/goals/progress', {
                method: 'POST',
                headers: GoalsUtils.getHeadersWithTimezone(),
                body: JSON.stringify({
                    metric_type: goal.metricType,
                    start_date: goal.startDate,
                    end_date: goal.endDate,
                    media_type: goal.mediaType || 'ALL',
                    game_id: goal.gameId || '',
                    goals_settings: effectiveGoalsSettings
                })
            });

            if (!response.ok) {
                const errorData = await response.json();
                throw new Error(errorData.error || 'Failed to fetch goal progress');
            }

            const data = await response.json();
            console.log(`Progress for goal "${goal.name}":`, data.progress);

            return data.progress;
        } catch (error) {
            console.error(`Error calculating progress for goal "${goal.name}":`, error);
            return 0;
        }
    }

    // Choosing which goals appear in the overlay (and in which view) is configured
    // overlay-side in the GSM Overlay settings window, not here — the goals page just
    // defines the goals and the overlay reads them from /api/goals/active.

    // Helper function to render a custom goal card
    function renderCustomGoalCard(goal, currentProgress) {
        // Add media type badge if not ALL
        const mediaTypeBadge = goal.mediaType && goal.mediaType !== 'ALL'
            ? `<div class="media-type-badge" data-type="${goal.mediaType}">
                   ${goal.mediaType}
               </div>`
            : '';
        
        // Handle custom metric type differently
        if (goal.metricType === 'custom') {
            return `
                <div class="goal-progress-item custom-goal-item custom-goal-checkbox-item" data-goal-id="${goal.id}">
                    <div class="goal-progress-header">
                        <div class="goal-progress-label">
                            <span class="goal-icon">${goal.icon}</span>
                            ${goal.name}
                        </div>
                    </div>
                    ${mediaTypeBadge}
                    ${GoalsUtils.renderActionButtons(goal.id)}
                </div>
            `;
        }

        // Handle static goals - show cumulative progress only, no target
        const isStatic = ['hours_static', 'characters_static', 'cards_static'].includes(goal.metricType);
        if (isStatic) {
            const formattedCurrent = goal.metricType === 'hours_static' ? formatHours(currentProgress, globalUseRawHours) :
                goal.metricType === 'characters_static' ? formatGoalNumber(currentProgress) :
                    currentProgress.toLocaleString();

            // Format the target value for display
            let formattedTarget;
            if (goal.metricType === 'hours_static') {
                formattedTarget = formatHours(goal.targetValue, globalUseRawHours);
            } else if (goal.metricType === 'characters_static') {
                formattedTarget = formatGoalNumber(goal.targetValue);
            } else {
                formattedTarget = goal.targetValue.toLocaleString();
            }
            
            return `
                <div class="goal-progress-item custom-goal-item" data-goal-id="${goal.id}">
                    <div class="goal-progress-header">
                        <div class="goal-progress-label">
                            <span class="goal-icon">${goal.icon}</span>
                            ${goal.name}
                        </div>
                        <div class="goal-progress-values">
                            <span class="goal-current">${formattedCurrent}</span>
                            <span class="goal-separator" style="opacity: 0.5;"> total</span>
                        </div>
                    </div>
                    ${mediaTypeBadge}
                    <div class="custom-goal-date-range" style="margin: 8px 0; padding: 6px 12px; background: var(--bg-tertiary); border-radius: 6px; border-left: 3px solid var(--primary-color); font-size: 0.9em;">
                        <span style="opacity: 0.8;">♾️</span>
                        <strong style="margin-left: 4px;">Daily Target: ${formattedTarget}</strong>
                    </div>
                    ${GoalsUtils.renderActionButtons(goal.id)}
                </div>
            `;
        }

        // Regular goal rendering
        const percentage = Math.min(100, (currentProgress / goal.targetValue) * 100);
        const formattedCurrent = goal.metricType === 'hours' ? formatHours(currentProgress, globalUseRawHours) :
            goal.metricType === 'characters' ? formatGoalNumber(currentProgress) :
                currentProgress.toLocaleString();
        const formattedTarget = goal.metricType === 'hours' ? formatHours(goal.targetValue, globalUseRawHours) :
            goal.metricType === 'characters' ? formatGoalNumber(goal.targetValue) :
                goal.targetValue.toLocaleString();

        const progressBarClass = `completion-${Math.floor(percentage / 25) * 25}`;

        // Format dates for display - parse YYYY-MM-DD as local date
        const startDate = GoalsUtils.parseLocalDate(goal.startDate);
        let formattedStartDate = 'N/A';

        if (startDate && startDate >= new Date(1980, 0, 1)) {
            formattedStartDate = GoalsUtils.formatGoalDate(goal.startDate);
        }
        const formattedEndDate = GoalsUtils.formatGoalDate(goal.endDate);

        return `
            <div class="goal-progress-item custom-goal-item" data-goal-id="${goal.id}">
                <div class="goal-progress-header">
                    <div class="goal-progress-label">
                        <span class="goal-icon">${goal.icon}</span>
                        ${goal.name}
                    </div>
                    <div class="goal-progress-values">
                        <span class="goal-current">${formattedCurrent}</span>
                        <span class="goal-separator">/</span>
                        <span class="goal-target">${formattedTarget}</span>
                    </div>
                </div>
                ${mediaTypeBadge}
                <div class="custom-goal-date-range" style="margin: 8px 0; padding: 6px 12px; background: var(--bg-tertiary); border-radius: 6px; border-left: 3px solid var(--primary-color); font-size: 0.9em;">
                    <span style="opacity: 0.8;">📅</span>
                    <strong style="margin-left: 4px;">${formattedStartDate}</strong>
                    <span style="margin: 0 6px; opacity: 0.6;">→</span>
                    <strong>${formattedEndDate}</strong>
                </div>
                <div class="goal-progress-bar">
                    <div class="goal-progress-fill ${progressBarClass}" style="width: ${percentage}%"></div>
                </div>
                <div class="goal-progress-info">
                    <span class="goal-percentage">${Math.floor(percentage)}%</span>
                </div>
                ${GoalsUtils.renderActionButtons(goal.id)}
            </div>
        `;
    }

    async function fetchGoalTodayProgress(goal, goalsSettings) {
        const response = await fetch('/api/goals/today-progress', {
            method: 'POST',
            headers: GoalsUtils.getHeadersWithTimezone(),
            body: JSON.stringify({
                goal_id: goal.id,
                metric_type: goal.metricType,
                target_value: goal.targetValue,
                start_date: goal.startDate,
                end_date: goal.endDate,
                media_type: goal.mediaType || 'ALL',
                game_id: goal.gameId || '',
                goals_settings: goalsSettings
            })
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch today progress for goal ${goal.id}`);
        }

        return response.json();
    }

    // Function to load goal progress chart
    async function loadGoalProgress(dashboardData = null) {
        const goalProgressChart = document.getElementById('goalProgressChart');
        const goalProgressLoading = document.getElementById('goalProgressLoading');
        const goalProgressError = document.getElementById('goalProgressError');

        if (!goalProgressChart) return;

        try {
            goalProgressLoading.style.display = 'flex';
            goalProgressError.style.display = 'none';

            const effectiveDashboardData = dashboardData || await GoalsDataManager.fetchDashboard();
            applyTimeFormatPreference(effectiveDashboardData?.goals_settings);

            // Load and render custom goals
            const customGoals = await CustomGoalsManager.getActive();
            const goalProgressGrid = document.querySelector('.goal-progress-grid');
            const goalProgressById = effectiveDashboardData?.goal_progress || {};

            // Remove existing custom goal cards
            const existingCustomGoals = goalProgressGrid.querySelectorAll('.custom-goal-item');
            existingCustomGoals.forEach(el => el.remove());

            const renderedCards = customGoals.map((goal) => {
                console.log('Processing goal:', goal);

                const isStatic = ['hours_static', 'characters_static', 'cards_static'].includes(goal.metricType);
                
                if (goal.metricType === 'custom') {
                    return renderCustomGoalCard(goal, 0);
                }

                const progress = Number(goalProgressById?.[goal.id]?.progress || 0);
                console.log(`Goal "${goal.name}" progress: ${progress}`);
                return renderCustomGoalCard(goal, progress);
            });

            if (customGoals.length > 0) {
                console.log(`Rendering ${customGoals.length} custom goals`);
                goalProgressGrid.insertAdjacentHTML('beforeend', renderedCards.join(''));
            } else {
                console.log('No custom goals to render');
            }

            goalProgressLoading.style.display = 'none';

        } catch (error) {
            console.error('Error loading goal progress:', error);
            goalProgressLoading.style.display = 'none';
            goalProgressError.style.display = 'block';
        }
    }

    // Helper function to render a custom goal today item
    function renderCustomGoalTodayItem(goal, todayData) {
        // Add media type badge if not ALL
        const mediaTypeBadge = goal.mediaType && goal.mediaType !== 'ALL'
            ? `<div class="media-type-badge" data-type="${goal.mediaType}">
                   ${goal.mediaType}
               </div>`
            : '';
        
        // Handle custom metric type with checkbox
        if (goal.metricType === 'custom') {
            const isCompleted = CustomGoalCheckboxManager.isCompletedToday(goal.id);
            const checkboxClass = isCompleted ? 'custom-goal-checkbox-checked' : '';
            const disabledAttr = isCompleted ? 'disabled' : '';

            return `
                <div class="dashboard-stat-item goal-stat-item custom-goal-checkbox-item tooltip ${checkboxClass}"
                     data-tooltip="Click to mark ${goal.name} as complete for today"
                     data-goal-id="${goal.id}">
                    <div class="custom-goal-checkbox-container" onclick="handleCustomGoalCheckboxClick('${goal.id}')" ${disabledAttr}>
                        <div class="custom-goal-title">
                            <span class="goal-icon">${goal.icon}</span>
                            <span>${goal.name}</span>
                        </div>
                        <div class="custom-goal-checkbox">
                            <span class="custom-goal-checkbox-icon">${isCompleted ? '✓' : ''}</span>
                        </div>
                    </div>
                    ${mediaTypeBadge}
                </div>
            `;
        }

        // Regular goal rendering
        const metricLabels = GoalsUtils.getMetricLabels();
        const metricLabel = metricLabels[goal.metricType] || 'Progress';

        // Format values based on metric type (handle _static suffix)
        let formattedProgress, formattedRequired;
        const baseMetricType = goal.metricType.replace('_static', '');
        
        if (baseMetricType === 'hours') {
            // Dailies should retain minutes so a 39-minute goal does not display
            // as a rounded "1h" value when the global raw-hours setting is enabled.
            formattedProgress = formatHours(todayData.progress);
            formattedRequired = formatHours(todayData.required);
        } else if (baseMetricType === 'characters') {
            formattedProgress = formatGoalNumber(todayData.progress);
            formattedRequired = formatGoalNumber(todayData.required);
        } else if (baseMetricType === 'cards' || goal.metricType === 'mature_cards' /* || goal.metricType === 'anki_backlog' */) {
            formattedProgress = todayData.progress.toLocaleString();
            formattedRequired = todayData.required.toLocaleString();
        } else {
            formattedProgress = todayData.progress.toLocaleString();
            formattedRequired = todayData.required.toLocaleString();
        }

        // Check if goal is met
        const isGoalMet = todayData.progress >= todayData.required;
        const goalMetClass = isGoalMet ? 'goal-met' : '';

        // For hours-based goals, formatHours already includes the unit (e.g., "25m", "1h 30m")
        // so we don't need to show the metric label
        const showMetricLabel = baseMetricType !== 'hours';

        return `
            <div class="dashboard-stat-item goal-stat-item custom-goal-today-item tooltip ${goalMetClass}"
                 data-tooltip="Your progress toward today's ${goal.name} goal"
                 data-goal-id="${goal.id}">
                <span class="dashboard-stat-value">
                    <span class="goal-icon" style="margin-right: 4px;">${goal.icon}</span>
                    <span>${formattedProgress}</span>
                    <span class="goal-separator">/</span>
                    <span>${formattedRequired}</span>
                    ${showMetricLabel ? `<span style="margin-left: 4px;">${metricLabel}</span>` : ''}
                </span>
                <span class="dashboard-stat-label">${goal.name}</span>
                ${mediaTypeBadge}
            </div>
        `;
    }

    // Global function to handle custom goal checkbox clicks
    window.handleCustomGoalCheckboxClick = async function (goalId) {
        const isCompleted = CustomGoalCheckboxManager.isCompletedToday(goalId);

        if (isCompleted) {
            return; // Already completed today, ignore click
        }

        // Mark as completed (now async)
        const state = await CustomGoalCheckboxManager.markCompleted(goalId);

        // Update UI
        const checkboxItem = document.querySelector(`.custom-goal-checkbox-item[data-goal-id="${goalId}"]`);
        if (checkboxItem) {
            checkboxItem.classList.add('custom-goal-checkbox-checked');
            const icon = checkboxItem.querySelector('.custom-goal-checkbox-icon');
            if (icon) {
                icon.textContent = '✓';
            }

            // Disable further clicks
            const container = checkboxItem.querySelector('.custom-goal-checkbox-container');
            if (container) {
                container.setAttribute('disabled', 'true');
            }
        }

        // Reload goal progress to update streak display
        loadGoalProgress();
        loadTrophyCabinet();
    };

    // Function to load today's goals
    async function loadTodayGoals(dashboardData = null) {
        try {
            const effectiveDashboardData = dashboardData || await GoalsDataManager.fetchDashboard();
            applyTimeFormatPreference(effectiveDashboardData?.goals_settings);

            const dateStr = effectiveDashboardData?.today_date || GoalsUtils.getTodayDateString();
            document.getElementById('todayGoalsDate').textContent = dateStr;

            let hasAnyTarget = false;

            // Load custom goals today progress
            const customGoals = await CustomGoalsManager.getInProgress();
            const todayGoalsStats = document.getElementById('todayGoalsStats');
            const todayProgressById = effectiveDashboardData?.today_progress || {};

            // Remove existing custom goal today items
            const existingCustomItems = todayGoalsStats.querySelectorAll('.custom-goal-today-item');
            existingCustomItems.forEach(el => el.remove());

            // Add custom goal today items
            if (customGoals.length > 0) {
                console.log(`Loading today progress for ${customGoals.length} custom goals`);
                const goalItems = customGoals.map((goal) => {
                    if (goal.metricType === 'custom') {
                        return {
                            hasTarget: true,
                            html: renderCustomGoalTodayItem(goal, null)
                        };
                    }

                    const todayData = todayProgressById?.[goal.id];
                    if (
                        todayData &&
                        todayData.has_target &&
                        !todayData.expired &&
                        !todayData.not_started &&
                        todayData.required > 0
                    ) {
                        return {
                            hasTarget: true,
                            html: renderCustomGoalTodayItem(goal, todayData)
                        };
                    }

                    return { hasTarget: false, html: '' };
                });

                const renderedItems = goalItems.filter(({ html }) => html);
                hasAnyTarget = goalItems.some(({ hasTarget }) => hasTarget);
                if (renderedItems.length > 0) {
                    todayGoalsStats.insertAdjacentHTML(
                        'beforeend',
                        renderedItems.map(({ html }) => html).join('')
                    );
                }
            }

            // Show/hide sections based on whether any targets are set
            if (hasAnyTarget) {
                document.getElementById('noTargetsMessage').style.display = 'none';
                document.getElementById('todayGoalsStats').style.display = 'grid';
            } else {
                document.getElementById('noTargetsMessage').style.display = 'block';
                document.getElementById('todayGoalsStats').style.display = 'none';
            }

        } catch (error) {
            console.error('Error loading today goals:', error);
        }
    }

    // Helper function to render a custom goal projection item
    function renderCustomGoalProjectionItem(goal, projectionData) {
        const metricLabels = GoalsUtils.getMetricLabels();
        const metricLabel = metricLabels[goal.metricType] || 'Progress';

        // Format projected value based on metric type
        let formattedProjection;
        if (goal.metricType === 'hours') {
            formattedProjection = formatHours(projectionData.projection, globalUseRawHours);
        } else if (goal.metricType === 'characters') {
            formattedProjection = formatGoalNumber(projectionData.projection);
        } else {
            formattedProjection = projectionData.projection.toLocaleString();
        }

        let formattedTarget;
        if (goal.metricType === 'hours') {
            formattedTarget = formatHours(projectionData.target, globalUseRawHours);
        } else if (goal.metricType === 'characters') {
            formattedTarget = formatGoalNumber(projectionData.target);
        } else {
            formattedTarget = projectionData.target.toLocaleString();
        }

        // Format target date - parse YYYY-MM-DD as local date
        const formattedTargetDate = GoalsUtils.formatGoalDate(projectionData.end_date);

        // Calculate projected completion date
        const remaining = Math.max(0, projectionData.target - projectionData.current);
        const daysToComplete = projectionData.daily_average > 0 ?
            Math.ceil(remaining / projectionData.daily_average) : 0;
        const completionDate = new Date(Date.now() + daysToComplete * 24 * 60 * 60 * 1000);
        const completionDateStr = completionDate.toLocaleDateString(navigator.language);

        // Determine pace status and badge
        const percentDiff = projectionData.percent_difference;
        let statusHTML, statusClass;

        if (percentDiff >= 5) {
            // Over-achieving by 5% or more
            const badge = `<span class="pace-badge pace-ahead">+${Math.floor(percentDiff)}%</span>`;
            statusHTML = `On Track! 🎉 ${badge}<br><small style="font-size: 0.85em; opacity: 0.9;">Est. completion: ${completionDateStr}</small>`;
            statusClass = 'dashboard-progress-value positive';
        } else if (percentDiff >= -5) {
            // Within ±5% - perfect pace
            const badge = `<span class="pace-badge pace-perfect">±${Math.abs(Math.floor(percentDiff))}%</span>`;
            statusHTML = `Perfect Pace! ✅ ${badge}<br><small style="font-size: 0.85em; opacity: 0.9;">Est. completion: ${completionDateStr}</small>`;
            statusClass = 'dashboard-progress-value positive';
        } else if (percentDiff >= -15) {
            // Slightly behind (-5% to -15%)
            const shortfall = projectionData.target - projectionData.projection;
            const formattedShortfall = goal.metricType === 'hours' ?
                formatHours(shortfall, globalUseRawHours) :
                (goal.metricType === 'characters' ? formatGoalNumber(shortfall) : shortfall);
            const badge = `<span class="pace-badge pace-behind-mild">${Math.floor(percentDiff)}%</span>`;
            statusHTML = `${formattedShortfall} short ${badge}<br><small style="font-size: 0.85em; opacity: 0.9;">Est. completion: ${completionDateStr}</small>`;
            statusClass = 'dashboard-progress-value';
        } else {
            // Significantly behind (< -15%)
            const shortfall = projectionData.target - projectionData.projection;
            const formattedShortfall = goal.metricType === 'hours' ?
                formatHours(shortfall, globalUseRawHours) :
                (goal.metricType === 'characters' ? formatGoalNumber(shortfall) : shortfall);
            const badge = `<span class="pace-badge pace-behind">${Math.floor(percentDiff)}%</span>`;
            statusHTML = `${formattedShortfall} short ${badge}<br><small style="font-size: 0.85em; opacity: 0.9;">Est. completion: ${completionDateStr}</small>`;
            statusClass = 'dashboard-progress-value';
        }

        // Return combined HTML with status summary inside the box
        return `
            <div class="dashboard-stat-item custom-goal-projection-item tooltip"
                 data-tooltip="Projected ${metricLabel.toLowerCase()} by ${formattedTargetDate} / goal"
                 data-goal-id="${goal.id}">
                <span class="dashboard-stat-value">
                    <span class="goal-icon" style="margin-right: 4px;">${goal.icon}</span>
                    ${formattedProjection}
                    <span class="goal-separator">/</span>
                    <span class="goal-target">${formattedTarget}</span>
                </span>
                <span class="dashboard-stat-label">${goal.name} by ${formattedTargetDate}</span>
                <div class="projection-status ${statusClass}" style="margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border-color); ${percentDiff < -5 ? 'color: var(--warning-color);' : ''} ${percentDiff < -15 ? 'color: var(--danger-color);' : ''}">
                    ${statusHTML}
                </div>
            </div>
        `;
    }

    // ================================
    // Trophy Cabinet Functions
    // ================================

    // Helper function to format achieved values for trophy display
    function formatAchievedValue(value, metricType) {
        const baseMetricType = metricType.replace('_static', '');
        if (baseMetricType === 'hours') {
            return formatHours(value, globalUseRawHours);
        } else if (baseMetricType === 'characters') {
            return formatGoalNumber(value);
        } else {
            return value.toLocaleString();
        }
    }

    // Render a single trophy card
    function renderTrophyCard(goal) {
        // Format progress and target
        const formattedProgress = formatAchievedValue(goal.current_progress, goal.metric_type);
        const formattedTarget = formatAchievedValue(goal.target_value, goal.metric_type);

        const isAchieved = goal.achieved !== false; // default true for backward compat

        // Date range display
        let dateRangeHTML = '';
        if (goal.is_custom) {
            dateRangeHTML = '<div class="trophy-date-range">✅ Completed Today</div>';
        } else if (goal.is_static) {
            dateRangeHTML = '<div class="trophy-date-range">♾️ Daily Target Met</div>';
        } else if (goal.start_date && goal.end_date) {
            const fmtStart = GoalsUtils.formatGoalDate(goal.start_date, { month: 'short', day: 'numeric' });
            const fmtEnd = GoalsUtils.formatGoalDate(goal.end_date);
            dateRangeHTML = `<div class="trophy-date-range">📅 ${fmtStart} → ${fmtEnd}</div>`;
        }

        // Media type badge
        const mediaTypeBadge = goal.media_type && goal.media_type !== 'ALL'
            ? `<div class="media-type-badge" data-type="${goal.media_type}">${goal.media_type}</div>`
            : '';

        // Completion badge
        if (isAchieved) {
            const overAchieved = goal.completion_percentage > 100;
            var badgeText = overAchieved
                ? `${Math.floor(goal.completion_percentage)}%`
                : '100%';
            var badgeClass = overAchieved ? 'trophy-badge-over' : 'trophy-badge-exact';
        } else {
            var badgeText = `${Math.floor(goal.completion_percentage)}%`;
            var badgeClass = 'trophy-badge-missed';
        }

        // Progress display (skip for custom checkbox goals)
        const progressHTML = goal.is_custom ? '' : `
            <div class="trophy-progress">
                <span class="trophy-achieved-value">${formattedProgress}</span>
                <span class="trophy-separator">/</span>
                <span class="trophy-target-value">${formattedTarget}</span>
            </div>
        `;

        // Progress bar for missed goals
        const percentage = Math.min(goal.completion_percentage, 100);
        const progressBarHTML = !isAchieved ? `
            <div class="trophy-progress-bar">
                <div class="trophy-progress-fill-missed" style="width: ${percentage}%"></div>
            </div>
        ` : '';

        const itemClass = isAchieved ? 'trophy-item' : 'trophy-item trophy-item-missed';

        return `
            <div class="${itemClass}" data-goal-id="${goal.goal_id}">
                <div class="trophy-badge ${badgeClass}">${badgeText}</div>
                <button class="trophy-delete-btn" onclick="event.stopPropagation(); deleteCustomGoal('${goal.goal_id}')" title="Delete goal">🗑️</button>
                <div class="trophy-icon">${isAchieved ? '🏆' : '📜'}</div>
                <div class="trophy-goal-icon">${goal.goal_icon}</div>
                <div class="trophy-name">${goal.goal_name}</div>
                ${progressHTML}
                ${progressBarHTML}
                ${dateRangeHTML}
                ${mediaTypeBadge}
            </div>
        `;
    }

    // Load trophy cabinet from API
    let _trophyCabinetLoading = false;
    async function loadTrophyCabinet() {
        // Prevent overlapping calls from racing and doubling the grid
        if (_trophyCabinetLoading) return;
        _trophyCabinetLoading = true;

        const trophyGrid = document.getElementById('trophyGrid');
        const loadingDiv = document.getElementById('trophyCabinetLoading');
        const emptyDiv = document.getElementById('trophyCabinetEmpty');
        const errorDiv = document.getElementById('trophyCabinetError');
        const subtitleEl = document.getElementById('trophyCabinetSubtitle');

        if (!trophyGrid) return;

        // Show loading, hide others
        loadingDiv.style.display = 'flex';
        emptyDiv.style.display = 'none';
        errorDiv.style.display = 'none';
        trophyGrid.innerHTML = '';

        try {
            const response = await fetch('/api/goals/achieved', {
                headers: GoalsUtils.getHeadersWithTimezone()
            });

            if (!response.ok) {
                throw new Error('Failed to fetch achieved goals');
            }

            const data = await response.json();
            loadingDiv.style.display = 'none';

            if (!data.achieved_goals || data.achieved_goals.length === 0) {
                emptyDiv.style.display = 'block';
                subtitleEl.textContent = 'Your achieved goals';
                return;
            }

            // Deduplicate goals by goal_id
            const seenIds = new Set();
            const uniqueGoals = data.achieved_goals.filter(g => {
                if (!g.goal_id || seenIds.has(g.goal_id)) return false;
                seenIds.add(g.goal_id);
                return true;
            });

            // Split into achieved (top) and missed expired (bottom)
            const achievedGoals = uniqueGoals.filter(g => g.achieved !== false);
            const missedGoals = uniqueGoals.filter(g => g.achieved === false);

            const achievedCount = achievedGoals.length;
            const missedCount = missedGoals.length;
            const totalCount = achievedCount + missedCount;
            subtitleEl.textContent = `${achievedCount} achieved` + (missedCount > 0 ? ` · ${missedCount} missed` : '');

            // Render achieved goals first
            for (const goal of achievedGoals) {
                const cardHTML = renderTrophyCard(goal);
                trophyGrid.insertAdjacentHTML('beforeend', cardHTML);
            }

            // Render missed goals with a separator if both sections exist
            if (missedGoals.length > 0 && achievedGoals.length > 0) {
                trophyGrid.insertAdjacentHTML('beforeend',
                    '<div class="trophy-section-divider"><span>Past Goals</span></div>'
                );
            }

            for (const goal of missedGoals) {
                const cardHTML = renderTrophyCard(goal);
                trophyGrid.insertAdjacentHTML('beforeend', cardHTML);
            }

        } catch (error) {
            console.error('Error loading trophy cabinet:', error);
            loadingDiv.style.display = 'none';
            errorDiv.style.display = 'block';
        } finally {
            _trophyCabinetLoading = false;
        }
    }

    // Function to load goal projections
    async function loadGoalProjections(dashboardData = null) {
        try {
            const effectiveDashboardData = dashboardData || await GoalsDataManager.fetchDashboard();
            applyTimeFormatPreference(effectiveDashboardData?.goals_settings);
            let hasAnyProjection = false;

            // Load custom goals projections (only for 4 core metrics)
            const customGoals = await CustomGoalsManager.getActive();
            const projectionStats = document.getElementById('projectionStats');
            const projectionsById = effectiveDashboardData?.projections || {};

            // If projectionStats doesn't exist (not on overview page), skip this function
            if (!projectionStats) {
                return;
            }

            // Remove existing custom goal projection items
            const existingCustomStats = projectionStats.querySelectorAll('.custom-goal-projection-item');
            existingCustomStats.forEach(el => el.remove());

            // Filter for only the 5 core metrics and goals that have started
            const coreMetrics = ['hours', 'characters', 'games', 'cards', 'mature_cards'];
            const now = new Date();

            const customGoalsWithProjections = customGoals.filter(goal => {
                // Must be a core metric
                if (!coreMetrics.includes(goal.metricType)) return false;

                // Must have started (today >= start_date)
                if (goal.startDate && GoalsUtils.goalDateBoundary(goal.startDate) > now) return false;

                return true;
            });

            // Add custom goal projection items
            if (customGoalsWithProjections.length > 0) {
                console.log(`Loading projections for ${customGoalsWithProjections.length} custom goals`);
                const renderedProjections = customGoalsWithProjections.map((goal) => {
                    const projectionData = projectionsById?.[goal.id];
                    if (!projectionData) {
                        return '';
                    }

                    return renderCustomGoalProjectionItem(goal, projectionData);
                });

                const visibleProjections = renderedProjections.filter(Boolean);
                hasAnyProjection = visibleProjections.length > 0;
                if (visibleProjections.length > 0) {
                    projectionStats.insertAdjacentHTML('beforeend', visibleProjections.join(''));
                }
            }

            // Show/hide sections
            if (hasAnyProjection) {
                document.getElementById('noProjectionsMessage').style.display = 'none';
                document.getElementById('projectionStats').style.display = 'grid';
            } else {
                document.getElementById('noProjectionsMessage').style.display = 'block';
                document.getElementById('projectionStats').style.display = 'none';
            }

        } catch (error) {
            console.error('Error loading goal projections:', error);
        }
    }

    // ================================
    // Custom Goal Modal Functionality
    // ================================
    const customGoalModal = document.getElementById('customGoalModal');
    const addCustomGoalBtn = document.getElementById('addCustomGoalBtn');
    const closeCustomGoalModal = document.getElementById('closeCustomGoalModal');
    const cancelCustomGoalBtn = document.getElementById('cancelCustomGoalBtn');
    const saveCustomGoalBtn = document.getElementById('saveCustomGoalBtn');
    const customGoalForm = document.getElementById('customGoalForm');
    const customGoalError = document.getElementById('customGoalError');
    const customGoalSuccess = document.getElementById('customGoalSuccess');
    const customGoalModalTitle = document.getElementById('customGoalModalTitle');

    let editingGoalId = null;

    // Function to update form field visibility based on metric type
    // Cache + populate the goal game selector (sorted by most recent line).
    let _goalGamesCache = null;
    async function populateGoalGameSelect(selectedId = '') {
        const select = document.getElementById('goalGameType');
        if (!select) return;
        if (!_goalGamesCache) {
            _goalGamesCache = await GoalsUtils.loadGamesSortedByLastLine();
        }
        const games = _goalGamesCache || [];
        select.innerHTML = '<option value="">Select a game…</option>' +
            games.map(g => {
                const id = g.id != null ? String(g.id) : '';
                const name = g.name || '(unnamed)';
                const charCount = g.charCount || 0;
                const mediaType = g.mediaType || '';
                return `<option value="${id}" data-name="${escapeHtmlAttr(name)}" data-char-count="${charCount}" data-media-type="${escapeHtmlAttr(mediaType)}">${escapeHtmlAttr(name)}</option>`;
            }).join('');
        if (selectedId) {
            select.value = String(selectedId);
        }
    }

    // Auto-fill the target with the selected game's character count for
    // "finish a game by date" goals. Only overwrites an empty field or a value
    // we previously auto-filled, so a manually typed target is preserved.
    let _lastAutoFilledCharCount = '';
    function applyGameCharCountToTarget() {
        // Only "finish a game by date" wants the target prefilled with the game's
        // total length; a "30 min daily" goal keeps the user-entered target.
        if (document.getElementById('goalMetricType')?.value !== 'finish_game') return;
        const select = document.getElementById('goalGameType');
        const targetInput = document.getElementById('goalTargetValue');
        if (!select || !targetInput) return;
        const opt = select.selectedOptions[0];
        const charCount = opt ? parseInt(opt.dataset.charCount, 10) || 0 : 0;
        if (!charCount) return;
        const current = targetInput.value.trim();
        if (current === '' || current === _lastAutoFilledCharCount) {
            targetInput.value = String(charCount);
            _lastAutoFilledCharCount = String(charCount);
        }
    }

    // Pre-tag a "finish a game by date" goal with the selected game's media type
    // (e.g. totsuraba → Visual Novel), pre-selected but overridable. Only overwrites
    // the default/previously auto-filled value so a manual override is preserved.
    let _lastAutoFilledMediaType = '';
    function applyGameMediaTypeToTarget() {
        if (document.getElementById('goalMetricType')?.value !== 'finish_game') return;
        const select = document.getElementById('goalGameType');
        const mediaSelect = document.getElementById('goalMediaType');
        if (!select || !mediaSelect) return;
        const opt = select.selectedOptions[0];
        const gameMediaType = opt ? (opt.dataset.mediaType || '') : '';
        // Only pre-select a type the dropdown actually offers.
        if (!gameMediaType || !Array.from(mediaSelect.options).some(o => o.value === gameMediaType)) return;
        const current = mediaSelect.value;
        if (current === 'ALL' || current === _lastAutoFilledMediaType) {
            mediaSelect.value = gameMediaType;
            _lastAutoFilledMediaType = gameMediaType;
        }
    }

    function escapeHtmlAttr(value) {
        return String(value)
            .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
            .replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function updateFormFieldsVisibility() {
        const metricType = document.getElementById('goalMetricType').value;
        const gameContainer = document.getElementById('goalGameContainer');
        const scopeContainer = document.getElementById('goalScopeToGameContainer');
        const scopeToggle = document.getElementById('goalScopeToGame');
        const isFinishGame = metricType === 'finish_game';
        const canScopeToGame = GAME_SCOPEABLE_METRIC_TYPES.includes(metricType);

        // Offer the "track only a specific game" toggle for scopeable metrics.
        // finish_game is always game-scoped, so the toggle isn't shown for it.
        if (scopeContainer) {
            scopeContainer.style.display = canScopeToGame ? 'block' : 'none';
        }
        if (!canScopeToGame && scopeToggle && !isFinishGame) {
            scopeToggle.checked = false;
        }

        const isGameScoped = isFinishGame || (canScopeToGame && scopeToggle && scopeToggle.checked);
        if (gameContainer) {
            gameContainer.style.display = isGameScoped ? 'block' : 'none';
            // Populate only when the list hasn't been built yet (>1 means real
            // game options exist). Re-running on every date keystroke would reset
            // the user's current selection.
            const gameSelect = document.getElementById('goalGameType');
            if (isGameScoped && gameSelect && gameSelect.options.length <= 1) {
                populateGoalGameSelect(gameSelect.value || '');
            }
        }

        // Media-type filter is meaningless when scoped to one game's lines, so hide
        // it for game-scoped goals — except finish_game, where the media type tags
        // the goal (pre-filled from the game, e.g. a VN) rather than filtering.
        const mediaTypeContainer = document.getElementById('goalMediaTypeContainer');
        if (mediaTypeContainer) {
            mediaTypeContainer.style.display = (isGameScoped && !isFinishGame) ? 'none' : 'block';
        }
        if (isFinishGame) {
            applyGameMediaTypeToTarget();
        }
        const targetValueContainer = document.getElementById('goalTargetValueContainer');
        const timeValueContainer = document.getElementById('goalTimeValueContainer');
        const datesContainer = document.getElementById('goalDatesContainer');
        const startDateContainer = document.getElementById('goalStartDateContainer');
        const customHelpText = document.getElementById('customGoalHelpText');
        const staticHelpText = document.getElementById('staticGoalHelpText');
        const ankiBacklogHelpText = document.getElementById('ankiBacklogHelpText');
        const targetValueInput = document.getElementById('goalTargetValue');
        const targetHoursInput = document.getElementById('goalTargetHours');
        const targetMinutesInput = document.getElementById('goalTargetMinutes');
        const startDateInput = document.getElementById('goalStartDate');
        const endDateInput = document.getElementById('goalEndDate');
        const endDateLabel = document.getElementById('goalEndDateLabel');
        const goalValueHelp = document.getElementById('goalValueHelp');
        const goalIconSelector = document.getElementById('goalIconSelector');
        const customGoalIcon = document.getElementById('customGoalIcon');

        console.log(`Updating form fields visibility for metric type: ${metricType}`);
        goalIconSelector.value = CustomGoalsManager.getDefaultIcon(metricType);

        const isStatic = ['hours_static', 'characters_static', 'cards_static'].includes(metricType);
        const isTimeBased = metricType === 'hours' || metricType === 'hours_static';

        if (metricType === 'custom') {
            // Hide fields for custom goals - use display none for complete removal
            targetValueContainer.style.display = 'none';
            timeValueContainer.style.display = 'none';
            datesContainer.style.display = 'none';
            customHelpText.style.display = 'block';
            if (staticHelpText) staticHelpText.style.display = 'none';
            if (ankiBacklogHelpText) ankiBacklogHelpText.style.display = 'none';

            // Remove required attributes
            targetValueInput.removeAttribute('required');
            targetHoursInput.removeAttribute('required');
            targetMinutesInput.removeAttribute('required');
            startDateInput.removeAttribute('required');
            endDateInput.removeAttribute('required');

            // Clear values to prevent validation issues
            targetValueInput.value = '';
            targetHoursInput.value = '';
            targetMinutesInput.value = '';
            startDateInput.value = '';
            endDateInput.value = '';
        } else if (isStatic) {
            // Show target, hide dates for static goals
            if (isTimeBased) {
                // For hours_static, show time inputs
                targetValueContainer.style.display = 'none';
                timeValueContainer.style.display = 'block';
                targetValueInput.removeAttribute('required');
                targetHoursInput.setAttribute('required', 'required');
            } else {
                // For other static goals, show regular target input
                targetValueContainer.style.display = 'block';
                timeValueContainer.style.display = 'none';
                targetValueInput.setAttribute('required', 'required');
                targetHoursInput.removeAttribute('required');
                targetMinutesInput.removeAttribute('required');
            }
            
            datesContainer.style.display = 'none';
            customHelpText.style.display = 'none';
            if (staticHelpText) staticHelpText.style.display = 'block';
            if (ankiBacklogHelpText) ankiBacklogHelpText.style.display = 'none';

            startDateInput.removeAttribute('required');
            endDateInput.removeAttribute('required');

            startDateInput.value = '';
            endDateInput.value = '';

            if (goalValueHelp) {
                goalValueHelp.innerHTML = 'Enter the target amount to complete each day.';
            }
        }
        // Requires keeping track of how many new cards a day are done, otherwise we can only calculate from today to the end date. Because of this, we cannot create nice dailies or progress bars that makes this no different from doing it by hand. Commenting out and might revisit later
        /* else if (metricType === 'anki_backlog') {
            // For anki_backlog, hide target value and start date, only show end date
            targetValueContainer.style.display = 'none';
            datesContainer.style.display = 'grid';
            if (startDateContainer) startDateContainer.style.display = 'none';
            customHelpText.style.display = 'none';
            if (ankiBacklogHelpText) ankiBacklogHelpText.style.display = 'block';
            if (endDateLabel) endDateLabel.textContent = 'Clear Backlog By';
            
            // Remove required attributes for target and start date
            targetValueInput.removeAttribute('required');
            startDateInput.removeAttribute('required');
            endDateInput.setAttribute('required', 'required');
            
            // Clear target value and start date
            targetValueInput.value = '';
            startDateInput.value = '';
        } */
        else if (metricType) {
            // Show fields for regular goals
            if (isTimeBased) {
                // For hours, show time inputs
                targetValueContainer.style.display = 'none';
                timeValueContainer.style.display = 'block';
                targetValueInput.removeAttribute('required');
                targetHoursInput.setAttribute('required', 'required');
            } else {
                // For other goals, show regular target input
                targetValueContainer.style.display = 'block';
                timeValueContainer.style.display = 'none';
                targetValueInput.setAttribute('required', 'required');
                targetHoursInput.removeAttribute('required');
                targetMinutesInput.removeAttribute('required');
            }
            
            datesContainer.style.display = 'grid';
            if (startDateContainer) startDateContainer.style.display = 'block';
            customHelpText.style.display = 'none';
            if (staticHelpText) staticHelpText.style.display = 'none';
            if (ankiBacklogHelpText) ankiBacklogHelpText.style.display = 'none';
            if (endDateLabel) endDateLabel.textContent = 'End Date & Time';

            // Add required attributes back
            startDateInput.setAttribute('required', 'required');
            endDateInput.setAttribute('required', 'required');

            // Suggestion logic for characters/hours
            if (goalValueHelp) {
                let suggestion = '';
                // Use elapsed days so a 24-hour challenge receives one day's suggested target.
                function getDaysBetween(start, end) {
                    if (!start || !end) return null;
                    const startDate = GoalsUtils.goalDateBoundary(start);
                    const endDate = GoalsUtils.goalDateBoundary(end, true);
                    if (isNaN(startDate) || isNaN(endDate)) return null;
                    return (endDate - startDate) / (1000 * 60 * 60 * 24);
                }

                const startDateVal = GoalsUtils.readGoalDateInput(startDateInput);
                const endDateVal = GoalsUtils.readGoalDateInput(endDateInput);
                const days = getDaysBetween(startDateVal, endDateVal);

                if (metricType === 'characters') {
                    if (window.averagePaceForPredictions && typeof window.averagePaceForPredictions.average_characters_per_day === 'number' && days && days > 0) {
                        const recommended = Math.round(window.averagePaceForPredictions.average_characters_per_day * days);
                        suggestion = `Tip: Your recent average is <b>${window.averagePaceForPredictions.average_characters_per_day.toLocaleString()}</b> characters/day.<br>For this date range (<b>${days.toLocaleString(undefined, { maximumFractionDigits: 2 })}</b> days), some suggested targets are:
                        <ul>
                        <li>Maintain: <b>${recommended.toLocaleString()}</b> characters.</li>
                        <li>+5%: <b>${Math.round(recommended * 1.05).toLocaleString()}</b> characters.</li>
                        <li>+10%: <b>${Math.round(recommended * 1.1).toLocaleString()}</b> characters.</li>
                        <li>+15%: <b>${Math.round(recommended * 1.15).toLocaleString()}</b> characters.</li>
                        </ul>`;
                    } else if (window.averagePaceForPredictions && typeof window.averagePaceForPredictions.average_characters_per_day === 'number') {
                        suggestion = `Tip: Your recent average is <b>${window.averagePaceForPredictions.average_characters_per_day.toLocaleString()}</b> characters per day.`;
                    } else {
                        suggestion = 'Enter the total number of characters you want to reach.';
                    }
                    goalValueHelp.innerHTML = suggestion;
                } else if (metricType === 'hours') {
                    const goalTimeHelp = document.getElementById('goalTimeHelp');
                    if (window.averagePaceForPredictions && typeof window.averagePaceForPredictions.average_hours_per_day === 'number' && days && days > 0) {
                        const recommended = window.averagePaceForPredictions.average_hours_per_day * days;
                        const recommendedHours = Math.floor(recommended);
                        const recommendedMinutes = Math.round((recommended - recommendedHours) * 60);
                        
                        const recPlus5 = recommended * 1.05;
                        const recPlus5Hours = Math.floor(recPlus5);
                        const recPlus5Minutes = Math.round((recPlus5 - recPlus5Hours) * 60);
                        
                        const recPlus10 = recommended * 1.1;
                        const recPlus10Hours = Math.floor(recPlus10);
                        const recPlus10Minutes = Math.round((recPlus10 - recPlus10Hours) * 60);
                        
                        const recPlus15 = recommended * 1.15;
                        const recPlus15Hours = Math.floor(recPlus15);
                        const recPlus15Minutes = Math.round((recPlus15 - recPlus15Hours) * 60);
                        
                        suggestion = `Tip: Your recent average is <b>${window.averagePaceForPredictions.average_hours_per_day.toFixed(2)}</b> hours/day.<br>For this date range (<b>${days.toLocaleString(undefined, { maximumFractionDigits: 2 })}</b> days), some recommended targets are:
                        <ul>
                        <li>Maintain: <b>${recommendedHours}h ${recommendedMinutes}m</b></li>
                        <li>+5%: <b>${recPlus5Hours}h ${recPlus5Minutes}m</b></li>
                        <li>+10%: <b>${recPlus10Hours}h ${recPlus10Minutes}m</b></li>
                        <li>+15%: <b>${recPlus15Hours}h ${recPlus15Minutes}m</b></li>
                        </ul>`;
                    } else if (window.averagePaceForPredictions && typeof window.averagePaceForPredictions.average_hours_per_day === 'number') {
                        suggestion = `Tip: Your recent average is <b>${window.averagePaceForPredictions.average_hours_per_day.toFixed(2)}</b> hours per day.`;
                    } else {
                        suggestion = 'Enter the target time you want to reach.';
                    }
                    if (goalTimeHelp) {
                        goalTimeHelp.innerHTML = suggestion;
                    }
                } else {
                    goalValueHelp.innerText = 'Enter the target value for your goal.';
                }
            }
        } else {
            // No metric type selected - hide help text but show fields
            customHelpText.style.display = 'none';
            if (staticHelpText) staticHelpText.style.display = 'none';
            if (ankiBacklogHelpText) ankiBacklogHelpText.style.display = 'none';
            targetValueContainer.style.display = 'block';
            timeValueContainer.style.display = 'none';
            datesContainer.style.display = 'grid';
            if (startDateContainer) startDateContainer.style.display = 'block';
            if (endDateLabel) endDateLabel.textContent = 'End Date & Time';
        }

        // "Finish a game by date": relabel the target as the game's total length
        // and the end date as the completion deadline.
        if (metricType === 'finish_game') {
            if (endDateLabel) endDateLabel.textContent = 'Finish By';
            if (goalValueHelp) {
                goalValueHelp.innerHTML = 'Enter the game\'s total length in <b>characters</b>. We auto-calculate the daily pace to finish by the date.';
            }
        }
    }

    // Add event listener to metric type select
    const goalMetricTypeSelect = document.getElementById('goalMetricType');
    const startDateInput = document.getElementById('goalStartDate');
    const endDateInput = document.getElementById('goalEndDate');
    document.getElementById('goalStartNow')?.addEventListener('click', () => {
        GoalsUtils.setDateTimeShortcut(startDateInput);
    });
    document.getElementById('goalEndIn24Hours')?.addEventListener('click', () => {
        GoalsUtils.setDateTimeShortcut(endDateInput, 24);
    });
    if (goalMetricTypeSelect) {
        goalMetricTypeSelect.addEventListener('change', updateFormFieldsVisibility);
    }
    const goalGameTypeSelect = document.getElementById('goalGameType');
    if (goalGameTypeSelect) {
        goalGameTypeSelect.addEventListener('change', applyGameCharCountToTarget);
        goalGameTypeSelect.addEventListener('change', applyGameMediaTypeToTarget);
    }
    const goalScopeToGameToggle = document.getElementById('goalScopeToGame');
    if (goalScopeToGameToggle) {
        goalScopeToGameToggle.addEventListener('change', updateFormFieldsVisibility);
    }
    if (startDateInput) {
        startDateInput.addEventListener('change', updateFormFieldsVisibility);
        startDateInput.addEventListener('input', updateFormFieldsVisibility);
    }
    if (endDateInput) {
        endDateInput.addEventListener('change', updateFormFieldsVisibility);
        endDateInput.addEventListener('input', updateFormFieldsVisibility);
    }
    const goalIconSelector = document.getElementById('goalIconSelector');

    if (goalIconSelector) {
        goalIconSelector.addEventListener('change', function () {
            const selectedIcon = goalIconSelector.value;
            const customGoalIconInput = document.getElementById('customGoalIcon');
            if (customGoalIconInput) {
                customGoalIconInput.value = selectedIcon;
            }
        });
    }

    // Open modal for creating new goal
    if (addCustomGoalBtn) {
        addCustomGoalBtn.addEventListener('click', function () {
            editingGoalId = null;
            _lastAutoFilledCharCount = '';
            _lastAutoFilledMediaType = '';
            customGoalModalTitle.textContent = 'Add Custom Goal';
            customGoalForm.reset();
            const now = new Date();
            GoalsUtils.setDateTimeShortcut(startDateInput, 0, now);
            GoalsUtils.setDateTimeShortcut(endDateInput, 24, now);
            customGoalModal.style.display = 'flex';
            customGoalModal.classList.add('show');
            clearCustomGoalMessages();
            // Reset field visibility
            updateFormFieldsVisibility();
        });
    }

    // Close custom goal modal function
    function closeCustomGoalModalFunc() {
        customGoalModal.style.display = 'none';
        customGoalModal.classList.remove('show');
        customGoalForm.reset();
        editingGoalId = null;
        clearCustomGoalMessages();
    }

    if (closeCustomGoalModal) {
        closeCustomGoalModal.addEventListener('click', closeCustomGoalModalFunc);
    }

    if (cancelCustomGoalBtn) {
        cancelCustomGoalBtn.addEventListener('click', closeCustomGoalModalFunc);
    }

    // Clear error/success messages
    function clearCustomGoalMessages() {
        if (customGoalError) customGoalError.style.display = 'none';
        if (customGoalSuccess) customGoalSuccess.style.display = 'none';
    }

    // Show error message
    function showCustomGoalError(message) {
        if (customGoalError) {
            customGoalError.textContent = message;
            customGoalError.style.display = 'block';
        }
        if (customGoalSuccess) {
            customGoalSuccess.style.display = 'none';
        }
    }

    // Show success message
    function showCustomGoalSuccess(message) {
        if (customGoalSuccess) {
            customGoalSuccess.textContent = message;
            customGoalSuccess.style.display = 'block';
        }
        if (customGoalError) {
            customGoalError.style.display = 'none';
        }
    }

    // Save custom goal (create or update)
    if (saveCustomGoalBtn) {
        saveCustomGoalBtn.addEventListener('click', async function () {
            clearCustomGoalMessages();

            const metricType = document.getElementById('goalMetricType').value;
            const icon = document.getElementById('customGoalIcon').value.trim() || document.getElementById('goalIconSelector').value.trim();
            
            // Determine target value based on metric type
            let targetValue;
            const isTimeBased = metricType === 'hours' || metricType === 'hours_static';
            
            if (isTimeBased) {
                // For time-based goals, convert hours and minutes to total hours
                const hours = parseInt(document.getElementById('goalTargetHours').value) || 0;
                const minutes = parseInt(document.getElementById('goalTargetMinutes').value) || 0;
                targetValue = hours + (minutes / 60);
            } else {
                // For other goals, use the regular target value
                targetValue = parseInt(document.getElementById('goalTargetValue').value);
            }
            
            const gameSelect = document.getElementById('goalGameType');
            const scopeToggle = document.getElementById('goalScopeToGame');
            const isGameScoped = metricType === 'finish_game'
                || (GAME_SCOPEABLE_METRIC_TYPES.includes(metricType) && scopeToggle && scopeToggle.checked);
            const gameId = isGameScoped && gameSelect ? gameSelect.value : '';
            const gameName = isGameScoped && gameSelect && gameSelect.selectedOptions[0]
                ? (gameSelect.selectedOptions[0].dataset.name || '') : '';

            if (isGameScoped && !gameId) {
                showCustomGoalError('Select a game for this goal, or turn off "Track only a specific game".');
                return;
            }

            const goalData = {
                name: document.getElementById('goalName').value.trim(),
                metricType: metricType,
                targetValue: targetValue,
                startDate: GoalsUtils.readGoalDateInput(startDateInput),
                endDate: GoalsUtils.readGoalDateInput(endDateInput),
                icon: icon,
                mediaType: document.getElementById('goalMediaType').value || 'ALL',
                gameId: gameId,
                gameName: gameName
            };

            // Requires keeping track of how many new cards a day are done, otherwise we can only calculate from today to the end date. Because of this, we cannot create nice dailies or progress bars that makes this no different from doing it by hand. Commenting out and might revisit later
            /* // For anki_backlog, set defaults for optional fields
            if (metricType === 'anki_backlog') {
                goalData.targetValue = 0;  // Always target 0 (clear all backlog)
                goalData.startDate = GoalsUtils.getTodayDateString();  // Start today
            } */

            // Validate
            const errors = CustomGoalsManager.validate(goalData);
            if (errors.length > 0) {
                showCustomGoalError(errors.join(', '));
                return;
            }

            try {
                if (editingGoalId) {
                    // Update existing goal
                    await CustomGoalsManager.update(editingGoalId, goalData);
                    showCustomGoalSuccess('Goal updated successfully!');
                } else {
                    // Create new goal
                    await CustomGoalsManager.create(goalData);
                    showCustomGoalSuccess('Goal created successfully!');
                }

                // Reload goal displays
                setTimeout(() => {
                    loadGoalProgress();
                    loadTodayGoals();
                    loadGoalProjections();
                    loadTrophyCabinet();
                    closeCustomGoalModalFunc();
                }, 1000);

            } catch (error) {
                console.error('Error saving custom goal:', error);
                showCustomGoalError('Failed to save goal: ' + error.message);
            }
        });
    }

    // Function to open edit modal for existing goal
    window.editCustomGoal = async function (goalId) {
        const goal = await CustomGoalsManager.getById(goalId);
        if (!goal) {
            alert('Goal not found');
            return;
        }

        editingGoalId = goalId;
        // Reset auto-fill trackers so the goal's saved target/media type (which may
        // be a manual override) is preserved rather than re-pulled from the game.
        _lastAutoFilledCharCount = '';
        _lastAutoFilledMediaType = '';
        customGoalModalTitle.textContent = 'Edit Custom Goal';

        document.getElementById('goalName').value = goal.name;
        document.getElementById('goalMetricType').value = goal.metricType;
        
        // For time-based goals, split target value into hours and minutes
        const isTimeBased = goal.metricType === 'hours' || goal.metricType === 'hours_static';
        if (isTimeBased && goal.targetValue) {
            const totalHours = goal.targetValue;
            const hours = Math.floor(totalHours);
            const minutes = Math.round((totalHours - hours) * 60);
            document.getElementById('goalTargetHours').value = hours;
            document.getElementById('goalTargetMinutes').value = minutes;
            document.getElementById('goalTargetValue').value = '';
        } else {
            document.getElementById('goalTargetValue').value = goal.targetValue || '';
            document.getElementById('goalTargetHours').value = '';
            document.getElementById('goalTargetMinutes').value = '';
        }
        
        GoalsUtils.setGoalDateInput(startDateInput, goal.startDate);
        GoalsUtils.setGoalDateInput(endDateInput, goal.endDate, true);
        document.getElementById('goalIconSelector').value = goal.icon;
        document.getElementById('customGoalIcon').value = goal.icon;
        document.getElementById('goalMediaType').value = goal.mediaType || 'ALL';

        // Restore the "track only a specific game" toggle for game-scoped goals
        // (finish_game is always scoped and has no toggle).
        const scopeToggle = document.getElementById('goalScopeToGame');
        if (scopeToggle) {
            scopeToggle.checked = !!goal.gameId && goal.metricType !== 'finish_game';
        }

        // Game-scoped goals: load the game list and preselect the goal's game.
        if (goal.gameId) {
            await populateGoalGameSelect(goal.gameId);
        }

        customGoalModal.style.display = 'flex';
        customGoalModal.classList.add('show');
        clearCustomGoalMessages();

        // Update field visibility based on goal type
        updateFormFieldsVisibility();
    };

    // Function to delete custom goal
    window.deleteCustomGoal = async function (goalId) {
        const goal = await CustomGoalsManager.getById(goalId);
        if (!goal) {
            alert('Goal not found');
            return;
        }

        if (confirm(`Are you sure you want to delete the goal "${goal.name}"?`)) {
            await CustomGoalsManager.delete(goalId);
            loadGoalProgress();
            loadTodayGoals();
            loadGoalProjections();
            loadTrophyCabinet();
        }
    };

    // ================================
    // Dailies Streak Functionality
    // ================================

    // Function to load and display dailies streak
    async function loadDailiesStreak(streakData = null) {
        try {
            let data = streakData;
            if (!data) {
                const response = await fetch('/api/goals/current_streak');
                if (!response.ok) {
                    throw new Error('Failed to fetch streak data');
                }

                data = await response.json();
            }
            const currentStreak = data.streak || 0;
            const longestStreak = data.longest_streak || 0;
            const lastCompletionDate = data.last_completion_date;

            // Update streak displays from database
            // If current streak is higher than longest streak, show current as longest too
            const displayLongestStreak = Math.max(currentStreak, longestStreak);
            document.getElementById('currentStreakValue').textContent = currentStreak;
            document.getElementById('longestStreakValue').textContent = displayLongestStreak;

            // Show the streak section
            document.getElementById('dailiesStreakSection').style.display = 'block';

            // Check if already completed today (use local timezone for consistency)
            const today = GoalsUtils.getTodayDateString();
            const isCompletedToday = lastCompletionDate === today;

            const completeDailiesBtn = document.getElementById('completeDailiesBtn');
            if (isCompletedToday) {
                completeDailiesBtn.textContent = 'Completed Today ✓';
                completeDailiesBtn.disabled = true;
            }

        } catch (error) {
            console.error('Error loading dailies streak:', error);
            // Still show the section with 0 streak
            document.getElementById('dailiesStreakSection').style.display = 'block';
        }
    }

    // Function to trigger confetti celebration with streak-based scaling
    function triggerStreakConfetti(streak) {
        if (typeof confetti === 'undefined') {
            console.warn('Confetti library not loaded');
            return;
        }

        // Calculate particle count: linear scaling from 50 to 200, capped at 7 days
        const effectiveStreak = Math.min(streak, 7);
        const particleCount = Math.floor(50 + (effectiveStreak * 1.5));

        // Fire confetti from multiple angles for a nice effect
        const duration = 3000;
        const animationEnd = Date.now() + duration;

        const fireConfetti = () => {
            const timeLeft = animationEnd - Date.now();

            if (timeLeft <= 0) {
                return;
            }

            // Fire from left side
            confetti({
                particleCount: Math.floor(particleCount / 3),
                angle: 60,
                spread: 55,
                origin: { x: 0, y: 0.6 },
                colors: ['#6366f1', '#8b5cf6', '#ec4899', '#f59e0b', '#22c55e']
            });

            // Fire from center
            confetti({
                particleCount: Math.floor(particleCount / 3),
                angle: 90,
                spread: 70,
                origin: { x: 0.5, y: 0.6 },
                colors: ['#6366f1', '#8b5cf6', '#ec4899', '#f59e0b', '#22c55e']
            });

            // Fire from right side
            confetti({
                particleCount: Math.floor(particleCount / 3),
                angle: 120,
                spread: 55,
                origin: { x: 1, y: 0.6 },
                colors: ['#6366f1', '#8b5cf6', '#ec4899', '#f59e0b', '#22c55e']
            });

            // Continue animation for higher streaks
            if (streak > 7) {
                requestAnimationFrame(fireConfetti);
            }
        };

        fireConfetti();
    }

    // Function to show the complete dailies confirmation modal
    async function showCompleteDailiesModal() {
        const modal = document.getElementById('completeDailiesModal');
        const loadingDiv = document.getElementById('tomorrowRequirementsLoading');
        const errorDiv = document.getElementById('tomorrowRequirementsError');
        const tableDiv = document.getElementById('tomorrowRequirementsTable');
        const noRequirementsDiv = document.getElementById('noRequirementsTomorrow');
        const tbody = document.getElementById('tomorrowRequirementsBody');

        // Show modal
        modal.style.display = 'flex';
        modal.classList.add('show');

        // Show loading state
        loadingDiv.style.display = 'block';
        errorDiv.style.display = 'none';
        tableDiv.style.display = 'none';
        noRequirementsDiv.style.display = 'none';
        tbody.innerHTML = '';

        try {
            const currentGoals = await GoalsUtils.getGoalsWithFallback();
            const goalsSettings = await GoalsUtils.prepareGoalsSettings();

            // Fetch tomorrow's requirements
            const response = await fetch('/api/goals/tomorrow-requirements', {
                method: 'POST',
                headers: GoalsUtils.getHeadersWithTimezone(),
                body: JSON.stringify({
                    current_goals: currentGoals,
                    goals_settings: goalsSettings
                })
            });

            if (!response.ok) {
                throw new Error('Failed to fetch tomorrow\'s requirements');
            }

            const data = await response.json();
            const requirements = data.requirements || [];

            // Hide loading
            loadingDiv.style.display = 'none';

            if (requirements.length === 0) {
                // Show no requirements message
                noRequirementsDiv.style.display = 'block';
            } else {
                // Populate table
                requirements.forEach(req => {
                    const row = document.createElement('tr');
                    row.innerHTML = `
                        <td>
                            <div class="goal-name-cell">
                                <span class="goal-icon">${req.goal_icon}</span>
                                <span>${req.goal_name}</span>
                            </div>
                        </td>
                        <td style="text-align: right;">
                            <span class="requirement-value">${req.formatted_required}</span>
                        </td>
                    `;
                    tbody.appendChild(row);
                });

                tableDiv.style.display = 'block';
            }

        } catch (error) {
            console.error('Error fetching tomorrow\'s requirements:', error);
            loadingDiv.style.display = 'none';
            errorDiv.textContent = error.message || 'Failed to load tomorrow\'s requirements';
            errorDiv.style.display = 'block';
        }
    }

    // Function to close the complete dailies modal
    function closeCompleteDailiesModal() {
        const modal = document.getElementById('completeDailiesModal');
        modal.style.display = 'none';
        modal.classList.remove('show');
    }

    // Function to handle Complete Dailies button click (now shows modal)
    async function handleCompleteDailies() {
        showCompleteDailiesModal();
    }

    // Function to actually complete dailies (called from modal confirmation)
    async function confirmCompleteDailies() {
        const completeDailiesBtn = document.getElementById('completeDailiesBtn');
        const dailiesMessage = document.getElementById('dailiesMessage');
        const confirmBtn = document.getElementById('confirmCompleteDailiesBtn');

        // Disable confirm button during processing
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Processing...';

        try {
            // Call API (reads from 'current' entry automatically)
            const response = await fetch('/api/goals/complete_todays_dailies', {
                method: 'POST',
                headers: GoalsUtils.getHeadersWithTimezone()
            });

            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.error || 'Failed to complete dailies');
            }

            // Success! Close modal
            closeCompleteDailiesModal();

            const newStreak = data.streak;
            const newLongestStreak = data.longest_streak || newStreak;

            // Update streak displays from API response
            document.getElementById('currentStreakValue').textContent = newStreak;
            document.getElementById('longestStreakValue').textContent = Math.max(newStreak, newLongestStreak);

            // Update button
            completeDailiesBtn.disabled = true;
            completeDailiesBtn.textContent = 'Completed Today ✓';

            // Show success message
            dailiesMessage.textContent = data.message || `Dailies completed! Current streak: ${newStreak} days 🔥`;
            dailiesMessage.className = 'dailies-message success';
            dailiesMessage.style.display = 'block';

            // Trigger confetti celebration!
            triggerStreakConfetti(newStreak);

        } catch (error) {
            console.error('Error completing dailies:', error);

            // Close modal
            closeCompleteDailiesModal();

            // Show error message
            dailiesMessage.textContent = error.message || 'Failed to complete dailies. Please try again.';
            dailiesMessage.className = 'dailies-message error';
            dailiesMessage.style.display = 'block';

            // Re-enable confirm button
            confirmBtn.disabled = false;
            confirmBtn.textContent = 'Complete Today';
        }
    }

    // Attach event listener to Complete Dailies button
    const completeDailiesBtn = document.getElementById('completeDailiesBtn');
    if (completeDailiesBtn) {
        completeDailiesBtn.addEventListener('click', handleCompleteDailies);
    }

    // Complete Dailies Modal event listeners
    const closeCompleteDailiesModalBtn = document.getElementById('closeCompleteDailiesModal');
    if (closeCompleteDailiesModalBtn) {
        closeCompleteDailiesModalBtn.addEventListener('click', closeCompleteDailiesModal);
    }

    const cancelCompleteDailiesBtn = document.getElementById('cancelCompleteDailiesBtn');
    if (cancelCompleteDailiesBtn) {
        cancelCompleteDailiesBtn.addEventListener('click', closeCompleteDailiesModal);
    }

    const confirmCompleteDailiesBtn = document.getElementById('confirmCompleteDailiesBtn');
    if (confirmCompleteDailiesBtn) {
        confirmCompleteDailiesBtn.addEventListener('click', confirmCompleteDailies);
    }

    // Close modal when clicking outside
    const completeDailiesModal = document.getElementById('completeDailiesModal');
    if (completeDailiesModal) {
        completeDailiesModal.addEventListener('click', function (e) {
            if (e.target === completeDailiesModal) {
                closeCompleteDailiesModal();
            }
        });
    }

    function scheduleDeferredGoalsTask(task, timeoutMs = 500) {
        const runTask = () => {
            Promise.resolve()
                .then(() => task())
                .catch((error) => {
                console.error('Deferred goals task failed:', error);
                });
        };

        if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(runTask, { timeout: timeoutMs });
            return;
        }

        window.setTimeout(runTask, 0);
    }

    // ================================
    // Easy Days Settings UI Functions
    // ================================

    // Load easy days settings into UI
    async function loadEasyDaysUI() {
        const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
        
        try {
            const settings = await EasyDaysManager.getSettings();
            
            days.forEach(day => {
                const slider = document.getElementById(`easyDay${day.charAt(0).toUpperCase() + day.slice(1)}`);
                const valueDisplay = document.getElementById(`easyDay${day.charAt(0).toUpperCase() + day.slice(1)}Value`);

                if (slider && valueDisplay) {
                    slider.value = settings[day];
                    valueDisplay.textContent = settings[day] + '%';
                }
            });
            
        } catch (error) {
            console.error('Error loading easy days settings:', error);
            // If all else fails, use defaults
            const defaultSettings = EasyDaysManager.getDefaultSettings();

            days.forEach(day => {
                const slider = document.getElementById(`easyDay${day.charAt(0).toUpperCase() + day.slice(1)}`);
                const valueDisplay = document.getElementById(`easyDay${day.charAt(0).toUpperCase() + day.slice(1)}Value`);

                if (slider && valueDisplay) {
                    slider.value = defaultSettings[day];
                    valueDisplay.textContent = defaultSettings[day] + '%';
                }
            });
        }
    }

    // Setup slider event listeners to update value displays
    function setupEasyDaySliders() {
        const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

        days.forEach(day => {
            const slider = document.getElementById(`easyDay${day}`);
            const valueDisplay = document.getElementById(`easyDay${day}Value`);

            if (slider && valueDisplay) {
                slider.addEventListener('input', function () {
                    valueDisplay.textContent = this.value + '%';
                });
            }
        });
    }


    // Fetch and store average reading pace for predictions

    async function getAveragePaceForPredictions() {
        try {
            const response = await fetch('/api/goals/reading-pace', {
                method: 'GET',
                headers: GoalsUtils.getHeadersWithTimezone()
            });
            if (response.ok) {
                window.averagePaceForPredictions = await response.json();
                console.log('Fetched average pace for predictions:', window.averagePaceForPredictions);
            } else {
                window.averagePaceForPredictions = null;
                console.error('Failed to fetch average pace');
            }
        } catch (error) {
            window.averagePaceForPredictions = null;
            console.error('Error fetching average pace:', error);
        }
    }

    // Settings modal functionality
    const settingsModal = document.getElementById('settingsModal');
    const settingsToggle = document.getElementById('settingsToggle');
    const closeSettingsModal = document.getElementById('closeSettingsModal');
    const cancelSettingsBtn = document.getElementById('cancelSettingsBtn');
    const saveSettingsBtn = document.getElementById('saveSettingsBtn');
    const settingsForm = document.getElementById('settingsForm');
    const settingsError = document.getElementById('settingsError');
    const settingsSuccess = document.getElementById('settingsSuccess');

    // Setup easy day sliders
    setupEasyDaySliders();

    // Load AnkiConnect settings into UI
    async function loadAnkiConnectUI() {
        const settings = await AnkiConnectManager.getSettings();
        const deckNameInput = document.getElementById('ankiDeckName');

        if (deckNameInput) {
            deckNameInput.value = settings.deckName || '';
        }
    }

    // Open settings modal
    if (settingsToggle) {
        settingsToggle.addEventListener('click', async function () {
            await loadEasyDaysUI();
            await loadAnkiConnectUI();
            settingsModal.style.display = 'flex';
            settingsModal.classList.add('show');
        });
    }

    // Close settings modal
    function closeGoalsSettingsModal() {
        settingsModal.style.display = 'none';
        settingsModal.classList.remove('show');
    }

    if (closeSettingsModal) {
        closeSettingsModal.addEventListener('click', closeGoalsSettingsModal);
    }

    if (cancelSettingsBtn) {
        cancelSettingsBtn.addEventListener('click', closeGoalsSettingsModal);
    }

    // Close modal when clicking outside
    settingsModal.addEventListener('click', function (e) {
        if (e.target === settingsModal) {
            closeGoalsSettingsModal();
        }
    });

    // Save settings
    if (saveSettingsBtn) {
        saveSettingsBtn.addEventListener('click', async function () {
            // Clear previous messages
            if (settingsError) settingsError.style.display = 'none';
            if (settingsSuccess) settingsSuccess.style.display = 'none';

            // Read all slider values
            const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
            const easyDaysSettings = {};

            days.forEach(day => {
                const slider = document.getElementById(`easyDay${day.charAt(0).toUpperCase() + day.slice(1)}`);
                if (slider) {
                    easyDaysSettings[day] = parseInt(slider.value);
                }
            });

            // Read AnkiConnect settings
            const deckNameInput = document.getElementById('ankiDeckName');
            const ankiConnectSettings = {
                deckName: deckNameInput ? deckNameInput.value.trim() : ''
            };

            try {
                // Save to database via GoalsDataManager
                await EasyDaysManager.saveSettings(easyDaysSettings);
                await AnkiConnectManager.saveSettings(ankiConnectSettings);

                if (settingsSuccess) {
                    settingsSuccess.textContent = 'Settings saved successfully!';
                    settingsSuccess.style.display = 'block';
                }

                // Close modal after a short delay
                setTimeout(() => {
                    closeGoalsSettingsModal();
                }, 1000);

            } catch (error) {
                console.error('Error saving settings to database:', error);
                if (settingsError) {
                    settingsError.textContent = 'Failed to save settings to database: ' + error.message;
                    settingsError.style.display = 'block';
                }
            }
        });
    }

    async function initializeGoalsPage() {
        let dashboardData = null;
        try {
            dashboardData = await GoalsDataManager.fetchDashboard();
            applyTimeFormatPreference(dashboardData?.goals_settings);
            console.log('Goals dashboard initialized from database');
        } catch (err) {
            console.error('Error initializing goals dashboard:', err);
        }

        await CustomGoalCheckboxManager.initializeForNewDay().catch(err => {
            console.error('Error initializing checkbox states:', err);
        });
        loadDailiesStreak(dashboardData?.current_streak || null);
        await Promise.allSettled([
            loadGoalProgress(dashboardData),
            loadTodayGoals(dashboardData),
            loadGoalProjections(dashboardData)
        ]);
        scheduleDeferredGoalsTask(loadTrophyCabinet);
        scheduleDeferredGoalsTask(getAveragePaceForPredictions);
    }

    void initializeGoalsPage();

    // Refresh timed goals while the page stays open so starts/deadlines do not
    // leave stale daily targets or progress cards on screen.
    let refreshingTimedGoals = false;
    async function refreshTimedGoals() {
        if (document.hidden || refreshingTimedGoals) return;
        const goals = GoalsDataManager.getCached()?.current_goals || [];
        if (!goals.some(goal => goal.startDate?.includes('T') || goal.endDate?.includes('T'))) return;
        refreshingTimedGoals = true;
        try {
            const dashboard = await GoalsDataManager.fetchDashboard(true);
            await Promise.allSettled([
                loadGoalProgress(dashboard), loadTodayGoals(dashboard), loadGoalProjections(dashboard), loadTrophyCabinet(),
            ]);
        } catch (error) {
            console.error('Error refreshing timed goals:', error);
        } finally {
            refreshingTimedGoals = false;
        }
    }
    setInterval(refreshTimedGoals, 60000);
    document.addEventListener('visibilitychange', refreshTimedGoals);

    // Make functions globally available
    window.loadGoalProgress = loadGoalProgress;
    window.loadTodayGoals = loadTodayGoals;
    window.loadGoalProjections = loadGoalProjections;
    window.loadTrophyCabinet = loadTrophyCabinet;

    // Refresh time displays when time format toggle changes
    window.refreshTimeDisplays = function() {
        globalUseRawHours = window.globalUseRawHours !== undefined ? window.globalUseRawHours : true;
        const dashboardData = GoalsDataManager.getDashboardCached();
        loadGoalProgress(dashboardData);
        loadTodayGoals(dashboardData);
        loadGoalProjections(dashboardData);
        scheduleDeferredGoalsTask(loadTrophyCabinet);
    };
});

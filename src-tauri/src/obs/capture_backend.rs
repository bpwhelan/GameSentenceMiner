use super::*;

impl Obs {
    pub(super) fn capture_preference(&self) -> Value {
        let active = self.native_enabled();
        json!({"active": active, "enabled": active})
    }

    pub(super) fn capture_tasks_stopping(&self) -> bool {
        self.0.switching.load(Ordering::Acquire) || self.0.shutting_down.load(Ordering::Acquire)
    }

    pub(super) fn start_capture_tasks(&self, app: &tauri::AppHandle) {
        let obs = self.clone();
        let app = app.clone();
        let task = tauri::async_runtime::spawn(async move {
            let capture = async {
                if (cfg!(windows) || !obs.native_enabled()) && (std::env::var_os("GSM_SMOKE_TEST").is_none()
                    || std::env::var("GSM_SMOKE_SUITE").as_deref() == Ok("remote-capture"))
                {
                    if let Err(e) = obs.remote_command(&app, "status").await {
                        crate::desktop_log::warn(&app, "remote-capture", e);
                    }
                }
                if obs.native_enabled() {
                    obs.clone().monitor_native(app.clone()).await;
                } else {
                    let (tx, rx) = tokio::sync::watch::channel(None);
                    tokio::join!(
                        obs.clone().sample_session(app.clone(), tx),
                        obs.clone().apply_settings(app.clone(), rx),
                        obs.clone().maintain(app.clone()),
                    );
                }
            };
            #[cfg(windows)]
            tokio::join!(
                capture,
                obs.clone().run_scene_switcher(app.clone()),
                game_audio::Monitor::run(&app, &obs),
            );
            #[cfg(not(windows))]
            capture.await;
        });
        *self.0.capture_tasks.lock().unwrap() = Some(task);
    }

    async fn stop_capture_backend(&self, app: &tauri::AppHandle) -> Result<(), String> {
        if self.native_enabled() {
            return self.shutdown_native(app).await;
        }
        let _lifecycle = self.0.lifecycle.write().await;
        let paths = self.paths()?;
        // Native capture edits the shared scene collection on disk. Let our local
        // OBS flush it and exit before handing ownership to the native recorder.
        let pid = self.running_pid(&paths)?;
        let launched_here = pid.is_some() && self.0.state.lock().unwrap().pid == pid;
        if pid.is_some() && (paths.managed()? || launched_here) {
            #[cfg(windows)]
            self.0.magpie.lock().await.release(self, app).await?;
            self.close_inner(app, json!({"ignoreCloseConfig": true}))
                .await?;
        } else {
            self.stop_obs_mining(app).await?;
        }
        Ok(())
    }

    async fn activate_capture_backend(
        &self,
        app: &tauri::AppHandle,
        native: bool,
        worker: Option<native_worker::Worker>,
    ) -> Result<(), String> {
        {
            let _connecting = self.0.connecting.lock().await;
            self.0
                .client
                .disconnect_primary()
                .await
                .map_err(|e| e.message)?;
            let _order = self.0.event_order.lock().unwrap();
            self.0.native_enabled.store(native, Ordering::Release);
            self.0.state.lock().unwrap().switcher.reset_collection();
            self.0.suspended.store(false, Ordering::Release);
            self.0.session.connection(None, None);
            self.0.session.invalidate(Some(("", "")));
            *self.0.policy.lock().unwrap() = policy::ReplayPolicy::default();
            self.0.replay_buffer_active.store(false, Ordering::Release);
            if let Some(mining) = app.try_state::<Arc<crate::mining::MiningService>>() {
                mining.set_obs_replay_active(false);
            }
        }
        if native {
            self.prepare_native(app, worker).await
        } else {
            self.start_selected_obs(app).await?;
            if self.paths()?.settings()?["open_obs"] != false {
                self.ready(app).await?;
            }
            Ok(())
        }
    }

    pub(super) async fn set_capture_backend(
        &self,
        app: &tauri::AppHandle,
        native: bool,
    ) -> Result<Value, String> {
        let _change = self.0.capture_change.write().await;
        let paths = self.paths()?;
        if self.0.shutting_down.load(Ordering::Acquire) {
            return Err("Capture is shutting down".into());
        }
        if self.native_enabled() == native {
            return Ok(self.capture_preference());
        }
        let worker = if native {
            Some(Self::prepare_native_worker(app).await?)
        } else {
            None
        };
        native_replay::save_preference(&paths.base, native)?;

        // Let the previous recorder finish its current operation, including saves
        // and longplay finalization. Only its monitor can publish a game session.
        self.0.switching.store(true, Ordering::Release);
        self.0.maintain_wake.notify_waiters();
        self.stop_remote().await;
        let task = self.0.capture_tasks.lock().unwrap().take();
        let result = async {
            if let Some(task) = task {
                task.await.map_err(err)?;
            }
            self.stop_capture_backend(app).await?;
            if let Err(error) = self.activate_capture_backend(app, native, worker).await {
                self.stop_capture_backend(app).await.map_err(|cleanup| {
                    format!("{error}. Could not stop the recorder: {cleanup}")
                })?;
                self.activate_capture_backend(app, !native, None)
                    .await
                    .map_err(|restore| {
                        format!("{error}. Could not restore the previous recorder: {restore}")
                    })?;
                return Err(error);
            }
            Ok(())
        }
        .await;
        self.0.switching.store(false, Ordering::Release);
        self.start_capture_tasks(app);
        let preference = self.capture_preference();
        self.emit(app, "obs.native.changed", preference.clone());
        if let Err(error) = result {
            if self.native_enabled() != native {
                native_replay::save_preference(&paths.base, self.native_enabled()).map_err(
                    |save| format!("{error}. Could not restore the capture preference: {save}"),
                )?;
            }
            return Err(error);
        }
        Ok(preference)
    }
}

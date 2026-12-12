#include "textthread.h"
#include <chrono>
#include <cstdio>

static HANDLE ready;
static std::wstring received;

static bool check(DWORD type, const std::vector<std::wstring>& parts, DWORD gap, bool fast)
{
    HookParam hp{};
    hp.type = type | USING_UNICODE;
    TextThread thread({}, hp, L"fixture");
    thread.Start();
    std::wstring expected;
    for (const auto& part : parts)
    {
        if (!expected.empty() && WaitForSingleObject(ready, gap) != WAIT_TIMEOUT) return false;
        thread.Push(reinterpret_cast<BYTE*>(const_cast<wchar_t*>(part.data())), static_cast<int>(part.size() * sizeof(wchar_t)));
        expected += part;
        if (type & FULL_STRING) expected += L'\n';
    }
    expected.erase(std::remove(expected.begin(), expected.end(), L'\0'), expected.end());
    const auto start = std::chrono::steady_clock::now();
    const auto result = WaitForSingleObject(ready, 2000);
    thread.Stop();
    const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - start).count();
    std::printf("%s, %zu fragment(s), %lld ms\n", fast ? "string" : "character stream", parts.size(), ms);
    return result == WAIT_OBJECT_0 && received == expected && (fast ? ms < 350 : ms >= 400);
}

int main()
{
    ready = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    if (!ready) return 1;
    TextThread::Output = [](TextThread&, std::wstring& text) {
        received = text;
        SetEvent(ready);
        return false;
    };
    bool ok = check(USING_STRING, {L"日本語です。"}, 0, true)
        && check(USING_STRING, {L"名前", L"台詞"}, 15, true)
        && check(FULL_STRING | USING_STRING, {L"字"}, 0, true)
        && check(0, {L"一", L"二", L"三"}, 90, false)
        && check(USING_STRING, {std::wstring(L"字\0", 2), L"🦀", L"語"}, 90, false);
    CloseHandle(ready);
    return ok ? 0 : 1;
}

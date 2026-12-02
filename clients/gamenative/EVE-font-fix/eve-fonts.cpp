#include <windows.h>
#include <filesystem>
#include <fstream>
#include <vector>
#include <string>
#include <stdexcept>
namespace fs = std::filesystem;
const wchar_t* replacements=L"Software\\Wine\\Fonts\\Replacements";
const wchar_t* saved=L"Software\\EVE-R Font Setup\\Originals";
const wchar_t* gothic=L"IPAGothic";
const wchar_t* mincho=L"IPAMincho";
void check(LONG e) { if(e!=ERROR_SUCCESS) throw std::runtime_error(std::to_string(e)); }
struct Key {
    HKEY h{};
    Key(const wchar_t* name) { check(RegCreateKeyExW(HKEY_CURRENT_USER,name,0,nullptr,0,KEY_READ|KEY_WRITE,nullptr,&h,nullptr)); }
    ~Key(){RegCloseKey(h);}
};
struct Value {DWORD type=REG_NONE; std::vector<BYTE> bytes;};
Value get(HKEY key,const wchar_t* name) {
    Value v; DWORD len=0; LONG e=RegQueryValueExW(key,name,nullptr,&v.type,nullptr,&len);
    if(e==ERROR_FILE_NOT_FOUND) return v;
    check(e); v.bytes.resize(len); check(RegQueryValueExW(key,name,nullptr,&v.type,v.bytes.data(),&len)); return v;
}
void configure(HKEY key,HKEY backup,const wchar_t* face,const wchar_t* family,bool undo) {
    auto previous=get(backup,face);
    auto current=get(key,face);
    if(undo) {
        if(previous.type==REG_NONE || current.type!=REG_SZ ||
           current.bytes.size()!=(wcslen(family)+1)*sizeof(wchar_t) ||
           memcmp(current.bytes.data(),family,current.bytes.size())!=0) return;
        if(previous.type==REG_BINARY && previous.bytes.empty()) check(RegDeleteValueW(key,face));
        else check(RegSetValueExW(key,face,0,previous.type,previous.bytes.data(),(DWORD)previous.bytes.size()));
        check(RegDeleteValueW(backup,face)); return;
    }
    if(previous.type==REG_NONE) check(RegSetValueExW(backup,face,0,current.type==REG_NONE?REG_BINARY:current.type,
        current.bytes.data(),(DWORD)current.bytes.size()));
    check(RegSetValueExW(key,face,0,REG_SZ,(const BYTE*)family,(DWORD)((wcslen(family)+1)*sizeof(wchar_t))));
}
std::string utf8(const wchar_t* w) { int n=WideCharToMultiByte(CP_UTF8,0,w,-1,nullptr,0,nullptr,nullptr);
    std::string s(n,0);WideCharToMultiByte(CP_UTF8,0,w,-1,s.data(),n,nullptr,nullptr);s.pop_back();return s; }
void report(std::ofstream& log,const wchar_t* requested) {
    HDC dc=CreateCompatibleDC(nullptr);
    HFONT font=CreateFontW(-24,0,0,0,FW_NORMAL,0,0,0,SHIFTJIS_CHARSET,0,0,0,0,requested);
    auto old=SelectObject(dc,font); UINT n=GetOutlineTextMetricsW(dc,0,nullptr);std::vector<BYTE> buf(n);
    if(n) {auto m=(OUTLINETEXTMETRICW*)buf.data(); if(GetOutlineTextMetricsW(dc,n,m))
        log<<utf8(requested)<<" -> "<<utf8((wchar_t*)(buf.data()+(size_t)m->otmpFamilyName))<<"\n";}
    SelectObject(dc,old);DeleteObject(font);DeleteDC(dc);
}
int WINAPI wWinMain(HINSTANCE,HINSTANCE,PWSTR args,int) {
    wchar_t exe[MAX_PATH],windows[MAX_PATH];GetModuleFileNameW(nullptr,exe,MAX_PATH);GetWindowsDirectoryW(windows,MAX_PATH);
    auto root=fs::path(exe).parent_path();bool undo=wcsstr(args,L"undo")!=nullptr;
    std::ofstream log(root/(undo?L"undo.log":L"setup.log"),std::ios::app);
    try {
        log<<"Starting "<<(undo?"undo":"setup")<<"\n";
        for(auto face:{L"MS Gothic",L"MS Mincho",L"ＭＳ ゴシック",L"ＭＳ 明朝"}) report(log,face);
        Key key(replacements), backup(saved);
        for(auto old:{L"NotoSansJP-Regular.ttf",L"NotoSerifCJKjp-Regular.otf"}) {
            if(get(backup.h,old).type==REG_DWORD) {
                auto file=fs::path(windows)/L"Fonts"/(std::wstring(L"EVE-R-")+old);
                RemoveFontResourceW(file.c_str());fs::remove(file);RegDeleteValueW(backup.h,old);
            }
        }
        for(auto name:{L"ipag.ttf",L"ipam.ttf"}) {
            auto dest=fs::path(windows)/L"Fonts"/(std::wstring(L"EVE-R-")+name);
            if(undo) {
                if(get(backup.h,name).type==REG_DWORD) {RemoveFontResourceW(dest.c_str());fs::remove(dest);RegDeleteValueW(backup.h,name);}
            } else {
                if(!fs::exists(dest)) {fs::copy_file(root/name,dest);DWORD one=1;check(RegSetValueExW(backup.h,name,0,REG_DWORD,(BYTE*)&one,sizeof(one)));}
                log<<"Loaded "<<utf8(name)<<": "<<AddFontResourceW(dest.c_str())<<"\n";
            }
        }
        for(auto name:{L"MS Gothic",L"ＭＳ ゴシック",L"MS PGothic",L"ＭＳ Ｐゴシック"}) configure(key.h,backup.h,name,gothic,undo);
        for(auto name:{L"MS Mincho",L"ＭＳ 明朝",L"MS PMincho",L"ＭＳ Ｐ明朝"}) configure(key.h,backup.h,name,mincho,undo);
        for(auto face:{gothic,mincho,L"MS Gothic",L"MS Mincho"})report(log,face);
        log<<"Complete\n";return 0;
    }catch(const std::exception& e){log<<"Failed: "<<e.what()<<"\n";return 1;}
}

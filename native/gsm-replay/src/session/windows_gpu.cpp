// WGC, the compositor and NVENC share one D3D11 device. Only compressed
// packets and explicitly requested snapshots cross this interface. Rust owns
// source selection and the replay clock.
#define NOMINMAX
#include <windows.h>
#include <roapi.h>
#include <d3d11.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>
#include "nvEncodeAPI.h"

using namespace winrt;
using namespace winrt::Windows::Graphics;
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;
using namespace winrt::Windows::Graphics::DirectX::Direct3D11;

namespace {
void apartment() {
    struct Apartment {
        HRESULT hr = RoInitialize(RO_INIT_MULTITHREADED);
        ~Apartment() {
            if (SUCCEEDED(hr))
                RoUninitialize();
        }
    };
    thread_local Apartment init;
    if (init.hr != RPC_E_CHANGED_MODE)
        check_hresult(init.hr);
}

constexpr char shader[] =
#include "../../../gsm-ocr-frame/src/gray_shader.h"
R"(
float4 pixel(float4 p : SV_Position) : SV_Target {
    uint2 xy = crop.xy + (uint2(p.xy) - dest.xy) * crop.zw / dest.zw;
    float4 c = source.Load(int3(xy, 0));
    return float4(c.a > 0 ? saturate(c.rgb / c.a) : c.rgb, 1);
}
)";

com_ptr<ID3DBlob> compile(char const *entry, char const *target) {
    com_ptr<ID3DBlob> code;
    check_hresult(D3DCompile(shader, sizeof(shader) - 1, nullptr, nullptr, nullptr, entry, target,
                             D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, code.put(), nullptr));
    return code;
}

// Older Windows SDKs and runtimes lack the optional capture interval property.
// Keep the WGC update ceiling at <=100ms even for low manual recording FPS so
// live OCR snapshots sharing this D3D11 session never stall waiting for a frame.
template <class Session> void set_interval(Session const &session, uint32_t fps) {
    auto interval = winrt::Windows::Foundation::TimeSpan{
        std::min<int64_t>(5000000 / std::max(fps, 1u), 1000000)
    };
    if constexpr (requires { session.MinUpdateInterval(interval); }) {
        try {
            session.MinUpdateInterval(interval);
        } catch (hresult_error const &) {
        }
    }
}

struct Recorder {
    HMODULE driver{};
    NV_ENCODE_API_FUNCTION_LIST api{};
    void *encoder{};
    NV_ENC_REGISTERED_PTR registered{};
    NV_ENC_OUTPUT_PTR output{};
    com_ptr<ID3D11Device> device;
    com_ptr<ID3D11DeviceContext> context;
    com_ptr<ID3D11Texture2D> canvas, source, color_staging, gray_staging;
    ID3D11Texture2D *mapped_staging{};
    com_ptr<ID3D11RenderTargetView> target;
    com_ptr<ID3D11ShaderResourceView> view;
    com_ptr<ID3D11VertexShader> vs;
    com_ptr<ID3D11PixelShader> ps, gray_ps;
    com_ptr<ID3D11Texture2D> gray_surface;
    com_ptr<ID3D11RenderTargetView> gray_target;
    com_ptr<ID3D11Buffer> geometry;
    IDirect3DDevice runtime{nullptr};
    Direct3D11CaptureFramePool pool{nullptr};
    GraphicsCaptureSession capture{nullptr};
    HWND window{};
    SizeInt32 pool_size{};
    uint32_t width{}, height{}, fps{};
    int codec{};
    std::vector<uint8_t> packet;

    ~Recorder() {
        close_source();
        if (registered)
            api.nvEncUnregisterResource(encoder, registered);
        if (output)
            api.nvEncDestroyBitstreamBuffer(encoder, output);
        if (encoder)
            api.nvEncDestroyEncoder(encoder);
        if (driver)
            FreeLibrary(driver);
    }

    void check(NVENCSTATUS status, char const *operation) {
        if (status != NV_ENC_SUCCESS) {
            char msg[400];
            auto detail = encoder && api.nvEncGetLastErrorString
                              ? api.nvEncGetLastErrorString(encoder)
                              : nullptr;
            snprintf(msg, sizeof(msg), "%s (%d) %s", operation, int(status), detail ? detail : "");
            throw std::runtime_error(msg);
        }
    }

    void open_session() {
        if (encoder) {
            api.nvEncDestroyEncoder(encoder);
            encoder = nullptr;
        }
        NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS session{NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER};
        session.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
        session.device = device.get();
        session.apiVersion = NVENCAPI_VERSION;
        check(api.nvEncOpenEncodeSessionEx(&session, &encoder), "open D3D11 encoder");
    }

    bool supports_guid(GUID const &wanted) {
        uint32_t count = 0;
        if (api.nvEncGetEncodeGUIDCount(encoder, &count) != NV_ENC_SUCCESS || count == 0)
            return true;
        std::vector<GUID> guids(count);
        if (api.nvEncGetEncodeGUIDs(encoder, guids.data(), count, &count) != NV_ENC_SUCCESS)
            return true;
        guids.resize(count);
        for (auto const &g : guids) {
            if (memcmp(&g, &wanted, sizeof(GUID)) == 0)
                return true;
        }
        return false;
    }

    void init_codec(GUID const &guid, bool is_av1, uint32_t w, uint32_t h, uint32_t rate,
                    uint32_t quality) {
        NV_ENC_PRESET_CONFIG preset{NV_ENC_PRESET_CONFIG_VER};
        preset.presetCfg.version = NV_ENC_CONFIG_VER;
        check(api.nvEncGetEncodePresetConfigEx(encoder, guid, NV_ENC_PRESET_P4_GUID,
                                               NV_ENC_TUNING_INFO_LOW_LATENCY, &preset),
              is_av1 ? "AV1 P4 preset" : "H.264 P4 preset");
        auto &config = preset.presetCfg;
        config.gopLength = rate * 2;
        config.frameIntervalP = 1;
        config.rcParams.rateControlMode = NV_ENC_PARAMS_RC_VBR;
        config.rcParams.targetQuality = static_cast<uint8_t>(quality);
        config.rcParams.averageBitRate = 0;
        config.rcParams.maxBitRate = 20000000;
        config.rcParams.vbvBufferSize = 40000000;
        config.rcParams.enableLookahead = 0;
        if (is_av1) {
            auto &av1 = config.encodeCodecConfig.av1Config;
            av1.idrPeriod = rate * 2;
            av1.repeatSeqHdr = 1;
            // WGC supplies SDR desktop RGB. Tag NVENC's limited-range BT.709
            // conversion so a decoder can recover the original RGB colors.
            av1.colorPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
            av1.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_SRGB;
            av1.matrixCoefficients = NV_ENC_VUI_MATRIX_COEFFS_BT709;
            av1.colorRange = 0;
        } else {
            config.profileGUID = NV_ENC_H264_PROFILE_HIGH_GUID;
            auto &h264 = config.encodeCodecConfig.h264Config;
            h264.idrPeriod = rate * 2;
            h264.repeatSPSPPS = 1;
            h264.outputAUD = 1;
            h264.chromaFormatIDC = 1;
            h264.level = NV_ENC_LEVEL_AUTOSELECT;
            auto &vui = h264.h264VUIParameters;
            vui.videoSignalTypePresentFlag = 1;
            vui.videoFormat = NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED;
            vui.videoFullRangeFlag = 0;
            vui.colourDescriptionPresentFlag = 1;
            vui.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
            vui.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_SRGB;
            vui.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;
        }
        NV_ENC_INITIALIZE_PARAMS init{NV_ENC_INITIALIZE_PARAMS_VER};
        init.encodeGUID = guid;
        init.presetGUID = NV_ENC_PRESET_P4_GUID;
        init.tuningInfo = NV_ENC_TUNING_INFO_LOW_LATENCY;
        init.encodeWidth = init.darWidth = w;
        init.encodeHeight = init.darHeight = h;
        init.frameRateNum = rate;
        init.frameRateDen = 1;
        init.enablePTD = 1;
        init.encodeConfig = &config;
        check(api.nvEncInitializeEncoder(encoder, &init),
              is_av1 ? "initialize AV1" : "initialize H.264");
    }

    void open(uint32_t w, uint32_t h, uint32_t rate, uint32_t quality, int codec_mode) {
        apartment();
        width = w;
        height = h;
        fps = rate;
        driver = LoadLibraryExW(L"nvEncodeAPI64.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!driver)
            throw std::runtime_error("NVIDIA encoder driver unavailable");
        auto load = reinterpret_cast<NVENCSTATUS(NVENCAPI *)(NV_ENCODE_API_FUNCTION_LIST *)>(
            GetProcAddress(driver, "NvEncodeAPICreateInstance"));
        if (!load)
            throw std::runtime_error("NVIDIA encoder API unavailable");
        api.version = NV_ENCODE_API_FUNCTION_LIST_VER;
        check(load(&api), "load NVENC");
        com_ptr<IDXGIFactory1> factory;
        check_hresult(CreateDXGIFactory1(IID_PPV_ARGS(factory.put())));
        for (UINT i = 0;; ++i) {
            com_ptr<IDXGIAdapter1> adapter;
            auto hr = factory->EnumAdapters1(i, adapter.put());
            if (hr == DXGI_ERROR_NOT_FOUND)
                break;
            check_hresult(hr);
            DXGI_ADAPTER_DESC1 desc{};
            check_hresult(adapter->GetDesc1(&desc));
            if (desc.VendorId != 0x10de || (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE))
                continue;
            check_hresult(D3D11CreateDevice(
                adapter.get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                nullptr, 0, D3D11_SDK_VERSION, device.put(), nullptr, context.put()));
            break;
        }
        if (!device)
            throw std::runtime_error("NVIDIA D3D11 adapter unavailable");
        com_ptr<IInspectable> inspectable;
        check_hresult(CreateDirect3D11DeviceFromDXGIDevice(device.as<IDXGIDevice>().get(),
                                                           inspectable.put()));
        runtime = inspectable.as<IDirect3DDevice>();
        open_session();
        struct Candidate {
            int id;
            bool is_av1;
            GUID guid;
        };
        std::vector<Candidate> candidates;
        if (codec_mode != 2)
            candidates.push_back({1, true, NV_ENC_CODEC_AV1_GUID});
        if (codec_mode != 1)
            candidates.push_back({2, false, NV_ENC_CODEC_H264_GUID});
        std::string last_failure = "No supported NVENC codec";
        bool tried_session = false;
        for (auto const &cand : candidates) {
            try {
                // A failed initialization (e.g. a tiny crop) can leave the
                // driver session unusable even for capability queries.
                if (tried_session)
                    open_session();
                if (!supports_guid(cand.guid))
                    continue;
                tried_session = true;
                init_codec(cand.guid, cand.is_av1, w, h, rate, quality);
                codec = cand.id;
                break;
            } catch (std::exception const &e) {
                last_failure = e.what();
            }
        }
        if (codec == 0)
            throw std::runtime_error(last_failure);
        D3D11_TEXTURE2D_DESC tex{};
        tex.Width = w;
        tex.Height = h;
        tex.MipLevels = tex.ArraySize = tex.SampleDesc.Count = 1;
        tex.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        tex.BindFlags = D3D11_BIND_RENDER_TARGET;
        check_hresult(device->CreateTexture2D(&tex, nullptr, canvas.put()));
        check_hresult(device->CreateRenderTargetView(canvas.get(), nullptr, target.put()));
        NV_ENC_REGISTER_RESOURCE reg{NV_ENC_REGISTER_RESOURCE_VER};
        reg.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
        reg.resourceToRegister = canvas.get();
        reg.width = w;
        reg.height = h;
        reg.bufferFormat = NV_ENC_BUFFER_FORMAT_ARGB;
        check(api.nvEncRegisterResource(encoder, &reg), "register canvas");
        registered = reg.registeredResource;
        NV_ENC_CREATE_BITSTREAM_BUFFER bits{NV_ENC_CREATE_BITSTREAM_BUFFER_VER};
        check(api.nvEncCreateBitstreamBuffer(encoder, &bits), "create bitstream");
        output = bits.bitstreamBuffer;
        auto v = compile("vertex", "vs_4_0"), p = compile("pixel", "ps_4_0");
        check_hresult(device->CreateVertexShader(v->GetBufferPointer(), v->GetBufferSize(), nullptr,
                                                 vs.put()));
        check_hresult(device->CreatePixelShader(p->GetBufferPointer(), p->GetBufferSize(), nullptr,
                                                ps.put()));
        D3D11_BUFFER_DESC buf{};
        buf.ByteWidth = 32;
        buf.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        check_hresult(device->CreateBuffer(&buf, nullptr, geometry.put()));
    }

    void close_source() noexcept {
        try {
            if (capture)
                capture.Close();
        } catch (...) {
        }
        try {
            if (pool)
                pool.Close();
        } catch (...) {
        }
        capture = nullptr;
        pool = nullptr;
        window = nullptr;
        source = nullptr;
        view = nullptr;
    }

    void select(HWND hwnd) {
        close_source();
        auto factory = get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        GraphicsCaptureItem item{nullptr};
        check_hresult(
            factory->CreateForWindow(hwnd, guid_of<GraphicsCaptureItem>(), put_abi(item)));
        pool_size = item.Size();
        pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            runtime, DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, pool_size);
        capture = pool.CreateCaptureSession(item);
        try {
            capture.IsCursorCaptureEnabled(false);
        } catch (hresult_error const &) {
        }
        try {
            capture.IsBorderRequired(false);
        } catch (hresult_error const &) {
        }
        set_interval(capture, fps);
        capture.StartCapture();
        window = hwnd;
    }

    // Returns the newest surface since the previous recorder tick, if any.
    // Reuse the SRV texture across updates. Never create a CPU staging texture.
    bool poll(HWND hwnd) {
        apartment();
        Direct3D11CaptureFrame newest{nullptr};
        if (hwnd != window) {
            select(hwnd);
            // Give a newly bound Magpie surface time to arrive before falling
            // back to the game. Steady-state polling never waits for a change.
            const auto deadline = GetTickCount64() + 350;
            while (!(newest = pool.TryGetNextFrame()) && GetTickCount64() < deadline)
                Sleep(2);
        }
        for (int i = 0; i < 2; ++i) {
            auto next = pool.TryGetNextFrame();
            if (!next)
                break;
            newest = std::move(next);
        }
        if (!newest)
            return false;
        auto size = newest.ContentSize();
        if (size.Width <= 0 || size.Height <= 0)
            return false;
        if (size.Width != pool_size.Width || size.Height != pool_size.Height) {
            // Rebinding WGC requests a fresh initial image at the new size.
            // Recreate alone can wait forever if the app holds its last image.
            newest.Close();
            select(hwnd);
            return false;
        }
        auto access =
            newest.Surface()
                .as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
        com_ptr<ID3D11Texture2D> texture;
        check_hresult(access->GetInterface(IID_PPV_ARGS(texture.put())));
        if (!source) {
            D3D11_TEXTURE2D_DESC desc{};
            texture->GetDesc(&desc);
            desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
            desc.MiscFlags = 0;
            desc.CPUAccessFlags = 0;
            desc.Usage = D3D11_USAGE_DEFAULT;
            check_hresult(device->CreateTexture2D(&desc, nullptr, source.put()));
            check_hresult(device->CreateShaderResourceView(source.get(), nullptr, view.put()));
        }
        context->CopyResource(source.get(), texture.get());
        return true;
    }

    void clear() {
        constexpr float black[] = {0, 0, 0, 1};
        context->ClearRenderTargetView(target.get(), black);
    }

    void read(uint32_t const *rect, uint32_t gray, uint8_t const **bytes, uint32_t *stride) {
        if (!source)
            throw std::runtime_error("Capture is changing size");
        D3D11_TEXTURE2D_DESC src{};
        source->GetDesc(&src);
        if (rect[0] >= src.Width || rect[1] >= src.Height || rect[2] > src.Width - rect[0] ||
            rect[3] > src.Height - rect[1])
            throw std::runtime_error("Snapshot is outside the current capture");
        D3D11_TEXTURE2D_DESC desc{};
        auto &staging = gray ? gray_staging : color_staging;
        if (staging)
            staging->GetDesc(&desc);
        const auto format = gray ? DXGI_FORMAT_R8_UINT : src.Format;
        if (desc.Width != rect[2] || desc.Height != rect[3] || desc.Format != format) {
            staging = nullptr;
            desc = src;
            desc.Width = rect[2];
            desc.Height = rect[3];
            desc.Format = format;
            desc.BindFlags = 0;
            desc.Usage = D3D11_USAGE_STAGING;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            check_hresult(device->CreateTexture2D(&desc, nullptr, staging.put()));
        }
        if (gray) {
            // Keep the encoder's color canvas untouched. Allocate the smaller
            // render target on the first gray request and reuse it across scans.
            if (!gray_ps) {
                auto p = compile("gray_pixel", "ps_4_0");
                check_hresult(device->CreatePixelShader(p->GetBufferPointer(), p->GetBufferSize(),
                                                        nullptr, gray_ps.put()));
            }
            D3D11_TEXTURE2D_DESC current{};
            if (gray_surface)
                gray_surface->GetDesc(&current);
            if (!gray_target || current.Width != desc.Width || current.Height != desc.Height) {
                gray_target = nullptr;
                gray_surface = nullptr;
                desc.BindFlags = D3D11_BIND_RENDER_TARGET;
                desc.Usage = D3D11_USAGE_DEFAULT;
                desc.CPUAccessFlags = 0;
                check_hresult(device->CreateTexture2D(&desc, nullptr, gray_surface.put()));
                check_hresult(device->CreateRenderTargetView(gray_surface.get(), nullptr,
                                                             gray_target.put()));
            }
            uint32_t data[] = {rect[0], rect[1], rect[2], rect[3], gray, 1, 0, 0};
            render(gray_target.get(), gray_ps.get(), data, 0, 0, rect[2], rect[3]);
            context->CopyResource(staging.get(), gray_surface.get());
        } else {
            D3D11_BOX box{rect[0], rect[1], 0, rect[0] + rect[2], rect[1] + rect[3], 1};
            context->CopySubresourceRegion(staging.get(), 0, 0, 0, 0, source.get(), 0, &box);
        }
        D3D11_MAPPED_SUBRESOURCE mapped{};
        check_hresult(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped));
        mapped_staging = staging.get();
        *bytes = static_cast<uint8_t const *>(mapped.pData);
        *stride = mapped.RowPitch;
    }

    void draw(uint32_t const *rect) {
        uint32_t sw = rect[2], sh = rect[3];
        double scale = std::min(double(width) / sw, double(height) / sh);
        uint32_t w = std::max(1u, uint32_t(sw * scale)), h = std::max(1u, uint32_t(sh * scale));
        uint32_t x = (width - w) / 2, y = (height - h) / 2;
        if (w != width || h != height)
            clear();
        uint32_t data[] = {rect[0], rect[1], sw, sh, x, y, w, h};
        render(target.get(), ps.get(), data, x, y, w, h);
    }

    void render(ID3D11RenderTargetView *rt, ID3D11PixelShader *shader, uint32_t const *data,
                uint32_t x, uint32_t y, uint32_t w, uint32_t h) {
        context->UpdateSubresource(geometry.get(), 0, nullptr, data, 0, 0);
        D3D11_VIEWPORT viewport{float(x), float(y), float(w), float(h), 0, 1};
        context->RSSetViewports(1, &viewport);
        auto srv = view.get();
        auto cb = geometry.get();
        context->OMSetRenderTargets(1, &rt, nullptr);
        context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context->VSSetShader(vs.get(), nullptr, 0);
        context->PSSetShader(shader, nullptr, 0);
        context->PSSetConstantBuffers(0, 1, &cb);
        context->PSSetShaderResources(0, 1, &srv);
        context->Draw(3, 0);
        srv = nullptr;
        context->PSSetShaderResources(0, 1, &srv);
        context->OMSetRenderTargets(0, nullptr, nullptr);
    }

    void encode(uint64_t tick, bool keyframe) {
        NV_ENC_MAP_INPUT_RESOURCE map{NV_ENC_MAP_INPUT_RESOURCE_VER};
        map.registeredResource = registered;
        check(api.nvEncMapInputResource(encoder, &map), "map canvas");
        struct Unmap {
            Recorder &r;
            NV_ENC_INPUT_PTR mapped;
            ~Unmap() { r.api.nvEncUnmapInputResource(r.encoder, mapped); }
        } unmap{*this, map.mappedResource};
        NV_ENC_PIC_PARAMS pic{NV_ENC_PIC_PARAMS_VER};
        pic.inputBuffer = map.mappedResource;
        pic.bufferFmt = map.mappedBufferFmt;
        pic.inputWidth = width;
        pic.inputHeight = height;
        pic.outputBitstream = output;
        pic.inputTimeStamp = tick;
        pic.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
        if (keyframe)
            pic.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
        check(api.nvEncEncodePicture(encoder, &pic), "encode picture");
        NV_ENC_LOCK_BITSTREAM bits{NV_ENC_LOCK_BITSTREAM_VER};
        bits.outputBitstream = output;
        check(api.nvEncLockBitstream(encoder, &bits), "read encoded packet");
        struct Unlock {
            Recorder &r;
            ~Unlock() { r.api.nvEncUnlockBitstream(r.encoder, r.output); }
        } unlock{*this};
        auto bytes = static_cast<uint8_t const *>(bits.bitstreamBufferPtr);
        if (!bits.bitstreamSizeInBytes)
            throw std::runtime_error("NVENC returned an empty packet");
        packet.assign(bytes, bytes + bits.bitstreamSizeInBytes);
    }
};

thread_local char last_error[512]{};
template <class F> int guarded(F operation) noexcept {
    try {
        operation();
        return 0;
    } catch (hresult_error const &e) {
        snprintf(last_error, sizeof(last_error), "D3D11/WGC HRESULT 0x%08x",
                 unsigned(e.code().value));
    } catch (std::exception const &e) {
        snprintf(last_error, sizeof(last_error), "%s", e.what());
    } catch (...) {
        snprintf(last_error, sizeof(last_error), "Unknown GPU capture failure");
    }
    return -1;
}
} // namespace

extern "C" {
char const *gsm_gpu_error() { return last_error; }
int gsm_gpu_open(uint32_t w, uint32_t h, uint32_t fps, uint32_t cq, int codec_mode,
                 int *selected_codec, Recorder **out) {
    return guarded([&] {
        auto r = std::make_unique<Recorder>();
        r->open(w, h, fps, cq, codec_mode);
        *selected_codec = r->codec;
        *out = r.release();
    });
}
void gsm_gpu_drop(Recorder *r) { delete r; }
int gsm_gpu_poll(Recorder *r, uintptr_t hwnd, uint32_t *w, uint32_t *h, int *changed) {
    return guarded([&] {
        *changed = r->poll(reinterpret_cast<HWND>(hwnd));
        *w = r->source ? r->pool_size.Width : 0;
        *h = r->source ? r->pool_size.Height : 0;
    });
}
void gsm_gpu_black(Recorder *r) {
    r->close_source();
    r->clear();
}
void gsm_gpu_draw(Recorder *r, uint32_t const *rect) { r->draw(rect); }
int gsm_gpu_read(Recorder *r, uint32_t const *rect, uint32_t gray, uint8_t const **bytes, uint32_t *stride) {
    return guarded([&] { r->read(rect, gray, bytes, stride); });
}
void gsm_gpu_unmap(Recorder *r) {
    if (r->mapped_staging) {
        r->context->Unmap(r->mapped_staging, 0);
        r->mapped_staging = nullptr;
    }
}
int gsm_gpu_packet(Recorder *r, uint64_t tick, int keyframe, uint8_t const **bytes, size_t *len) {
    return guarded([&] {
        r->encode(tick, keyframe != 0);
        *bytes = r->packet.data();
        *len = r->packet.size();
    });
}
}

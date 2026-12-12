// Runs on the WGC session's existing D3D11 context, under its session lock.
// No capture stream, encoder, callbacks or additional device are created here.
#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
#include <d3dcompiler.h>
#include <winrt/base.h>
#include <cstdint>
#include <cstring>

namespace {
using winrt::check_hresult;
using winrt::com_ptr;

constexpr char shader[] =
#include "../../../gsm-ocr-frame/src/gray_shader.h"
;

com_ptr<ID3DBlob> compile(const char *entry, const char *target) {
    com_ptr<ID3DBlob> code;
    check_hresult(D3DCompile(shader, sizeof(shader) - 1, nullptr, nullptr, nullptr, entry, target,
                             D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, code.put(), nullptr));
    return code;
}

struct Gray8 {
    com_ptr<ID3D11VertexShader> vertex;
    com_ptr<ID3D11PixelShader> pixel;
    com_ptr<ID3D11Buffer> geometry;
    com_ptr<ID3D11Texture2D> input, output, staging;
    com_ptr<ID3D11ShaderResourceView> view;
    com_ptr<ID3D11RenderTargetView> target;
    uint32_t width{}, height{};

    explicit Gray8(ID3D11Device *device) {
        // Reuse bytecode across WGC session lifetimes, even after a target change.
        static auto v = compile("vertex", "vs_4_0");
        static auto p = compile("gray_pixel", "ps_4_0");
        check_hresult(device->CreateVertexShader(v->GetBufferPointer(), v->GetBufferSize(),
                                                  nullptr, vertex.put()));
        check_hresult(device->CreatePixelShader(p->GetBufferPointer(), p->GetBufferSize(),
                                                 nullptr, pixel.put()));
        D3D11_BUFFER_DESC cb{};
        cb.ByteWidth = 8 * sizeof(uint32_t);
        cb.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        check_hresult(device->CreateBuffer(&cb, nullptr, geometry.put()));
    }

    void resize(ID3D11Device *device, uint32_t w, uint32_t h) {
        if (width == w && height == h)
            return;
        input = nullptr;
        view = nullptr;
        output = nullptr;
        target = nullptr;
        staging = nullptr;
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = w;
        desc.Height = h;
        desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
        desc.Format = DXGI_FORMAT_R8_UINT;
        desc.BindFlags = D3D11_BIND_RENDER_TARGET;
        check_hresult(device->CreateTexture2D(&desc, nullptr, output.put()));
        check_hresult(device->CreateRenderTargetView(output.get(), nullptr, target.put()));
        desc.BindFlags = 0;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        check_hresult(device->CreateTexture2D(&desc, nullptr, staging.put()));
        width = w;
        height = h;
    }

    void read(ID3D11Device *device, ID3D11DeviceContext *ctx, ID3D11Texture2D *source,
              const uint32_t *rect, uint32_t mode, uint32_t straight, uint8_t *pixels) {
        D3D11_TEXTURE2D_DESC desc{};
        source->GetDesc(&desc);
        auto x = rect[0], y = rect[1], w = rect[2], h = rect[3];
        if (!w || !h || x >= desc.Width || y >= desc.Height || w > desc.Width - x ||
            h > desc.Height - y || desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM)
            throw winrt::hresult_invalid_argument();
        resize(device, w, h);
        com_ptr<ID3D11ShaderResourceView> direct;
        if (!(desc.BindFlags & D3D11_BIND_SHADER_RESOURCE) ||
            FAILED(device->CreateShaderResourceView(source, nullptr, direct.put()))) {
            // Some WGC surfaces cannot be sampled directly. Copy the client region
            // on-device and reuse the input texture until the window resizes.
            if (!view) {
                desc.Width = w;
                desc.Height = h;
                desc.Usage = D3D11_USAGE_DEFAULT;
                desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
                desc.CPUAccessFlags = desc.MiscFlags = 0;
                check_hresult(device->CreateTexture2D(&desc, nullptr, input.put()));
                check_hresult(device->CreateShaderResourceView(input.get(), nullptr, view.put()));
            }
            D3D11_BOX box{x, y, 0, x + w, y + h, 1};
            ctx->CopySubresourceRegion(input.get(), 0, 0, 0, 0, source, 0, &box);
            x = y = 0;
        }
        const uint32_t data[] = {x, y, w, h, mode, straight, 0, 0};
        ctx->UpdateSubresource(geometry.get(), 0, nullptr, data, 0, 0);
        D3D11_VIEWPORT viewport{0, 0, float(w), float(h), 0, 1};
        ctx->RSSetViewports(1, &viewport);
        auto rt = target.get();
        auto cb = geometry.get();
        auto srv = direct ? direct.get() : view.get();
        ctx->OMSetRenderTargets(1, &rt, nullptr);
        ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        ctx->VSSetShader(vertex.get(), nullptr, 0);
        ctx->PSSetShader(pixel.get(), nullptr, 0);
        ctx->PSSetConstantBuffers(0, 1, &cb);
        ctx->PSSetShaderResources(0, 1, &srv);
        ctx->Draw(3, 0);
        srv = nullptr;
        ctx->PSSetShaderResources(0, 1, &srv);
        ctx->OMSetRenderTargets(0, nullptr, nullptr);
        ctx->CopyResource(staging.get(), output.get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        check_hresult(ctx->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped));
        const auto *src = static_cast<const uint8_t *>(mapped.pData);
        const bool valid = src && mapped.RowPitch >= w;
        if (valid) {
            for (size_t row = 0; row < h; ++row)
                std::memcpy(pixels + row * w, src + row * mapped.RowPitch, w);
        }
        ctx->Unmap(staging.get(), 0);
        if (!valid)
            throw winrt::hresult_error(E_FAIL);
    }
};
}

extern "C" HRESULT gsm_wgc_gray_read(void **state, ID3D11Device *device,
                                     ID3D11DeviceContext *ctx, ID3D11Texture2D *source,
                                     const uint32_t *rect, uint32_t mode, uint32_t straight,
                                     uint8_t *pixels) noexcept {
    try {
        if (!*state)
            *state = new Gray8(device);
        static_cast<Gray8 *>(*state)->read(device, ctx, source, rect, mode, straight, pixels);
        return S_OK;
    } catch (...) {
        return winrt::to_hresult();
    }
}

extern "C" void gsm_wgc_gray_drop(void *state) noexcept {
    delete static_cast<Gray8 *>(state);
}

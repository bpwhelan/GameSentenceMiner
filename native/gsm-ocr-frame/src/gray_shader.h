// Shared HLSL literal for standalone WGC and the native replay compositor.
// dest.x selects the luma formula. dest.y requests straight-alpha RGB.
R"(
cbuffer Geometry : register(b0) { uint4 crop; uint4 dest; };
Texture2D<float4> source : register(t0);
float4 vertex(uint i : SV_VertexID) : SV_Position {
    return float4(i == 1 ? 3 : -1, i == 2 ? -3 : 1, 0, 1);
}
// Match the CPU's straight-alpha conversion and the two integer luma formulas.
// The R8_UINT target avoids a normalized-format rounding step.
uint gray_pixel(float4 p : SV_Position) : SV_Target {
    uint4 c = uint4(round(source.Load(int3(crop.xy + uint2(p.xy), 0)) * 255.0));
    if (dest.y != 0 && c.a > 0 && c.a < 255)
        c.rgb = min((c.rgb * 255u + c.a / 2u) / c.a, 255u);
    if (dest.x == 1)
        return (2126u * c.r + 7152u * c.g + 722u * c.b) / 10000u;
    return (77u * c.r + 150u * c.g + 29u * c.b + 128u) >> 8u;
})"

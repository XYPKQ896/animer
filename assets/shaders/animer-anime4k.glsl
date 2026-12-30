//!DESC Animer Anime4K Cel Denoise (Pass 1)
//!HOOK MAIN
//!BIND HOOKED
//!SAVE ANIMER_DENOISE

// Edge-preserving bilateral cel-shading denoise: smooths H.264 blockiness in flat anime regions
// while preserving dark ink strokes and sharp edges.
vec4 hook() {
    vec2 px = HOOKED_pt;
    vec3 c0 = HOOKED_tex(HOOKED_pos).rgb;
    vec3 acc = c0 * 2.0;
    float wSum = 2.0;
    float sigmaColor = 0.065;
    float invSigma2 = 1.0 / (2.0 * sigmaColor * sigmaColor);

    for (int dy = -1; dy <= 1; dy++) {
        for (int dx = -1; dx <= 1; dx++) {
            if (dx == 0 && dy == 0) continue;
            vec3 s = HOOKED_tex(HOOKED_pos + vec2(float(dx), float(dy)) * px).rgb;
            vec3 diff = s - c0;
            float dist2 = dot(diff, diff);
            float wSpatial = (dx == 0 || dy == 0) ? 1.0 : 0.7;
            float w = wSpatial * exp(-dist2 * invSigma2);
            acc += s * w;
            wSum += w;
        }
    }
    return vec4(acc / wSum, 1.0);
}

//!DESC Animer Anime4K Line Restoration & Adaptive CAS (Pass 2)
//!HOOK MAIN
//!BIND ANIMER_DENOISE

float getLuma(vec3 rgb) {
    return dot(rgb, vec3(0.2126, 0.7152, 0.0722));
}

vec4 hook() {
    vec2 px = ANIMER_DENOISE_pt;
    vec3 tl = ANIMER_DENOISE_tex(ANIMER_DENOISE_pos + vec2(-px.x, -px.y)).rgb;
    vec3 tc = ANIMER_DENOISE_tex(ANIMER_DENOISE_pos + vec2(  0.0, -px.y)).rgb;
    vec3 tr = ANIMER_DENOISE_tex(ANIMER_DENOISE_pos + vec2( px.x, -px.y)).rgb;
    vec3 ml = ANIMER_DENOISE_tex(ANIMER_DENOISE_pos + vec2(-px.x,   0.0)).rgb;
    vec3 mc = ANIMER_DENOISE_tex(ANIMER_DENOISE_pos).rgb;
    vec3 mr = ANIMER_DENOISE_tex(ANIMER_DENOISE_pos + vec2( px.x,   0.0)).rgb;
    vec3 bl = ANIMER_DENOISE_tex(ANIMER_DENOISE_pos + vec2(-px.x,  px.y)).rgb;
    vec3 bc = ANIMER_DENOISE_tex(ANIMER_DENOISE_pos + vec2(  0.0,  px.y)).rgb;
    vec3 br = ANIMER_DENOISE_tex(ANIMER_DENOISE_pos + vec2( px.x,  px.y)).rgb;

    float lTL = getLuma(tl), lTC = getLuma(tc), lTR = getLuma(tr);
    float lML = getLuma(ml), lMC = getLuma(mc), lMR = getLuma(mr);
    float lBL = getLuma(bl), lBC = getLuma(bc), lBR = getLuma(br);

    // Sobel gradient for anime ink-line restoration
    float gx = (lTR + 2.0 * lMR + lBR) - (lTL + 2.0 * lML + lBL);
    float gy = (lBL + 2.0 * lBC + lBR) - (lTL + 2.0 * lTC + lTR);
    float grad = clamp(sqrt(gx * gx + gy * gy), 0.0, 1.0);

    // Subtle dark-line thinning along perpendicular edge normal
    vec3 darkMin = min(min(min(tc, bc), min(ml, mr)), mc);
    vec3 localMin = min(darkMin, min(min(tl, tr), min(bl, br)));
    vec3 localMax = max(max(max(tc, bc), max(ml, mr)), max(mc, max(max(tl, tr), max(bl, br))));

    float lineFactor = smoothstep(0.08, 0.42, grad) * 0.24;
    vec3 restored = mix(mc, darkMin, lineFactor * (1.0 - lMC));

    // Contrast Adaptive Sharpening finish with strict local min/max anti-ringing clamp
    vec3 mn = darkMin + localMin;
    vec3 mx = max(max(max(ml, mc), max(mr, tc)), bc) + localMax;
    vec3 amp = sqrt(clamp(min(mn, 2.0 - mx) / max(mx, vec3(1e-5)), 0.0, 1.0));
    vec3 w = amp * (-1.0 / 6.0);
    vec3 cas = (tc * w + ml * w + mr * w + bc * w + restored) / (1.0 + 4.0 * w);

    vec3 outRgb = clamp(cas, localMin, localMax);
    return vec4(outRgb, 1.0);
}

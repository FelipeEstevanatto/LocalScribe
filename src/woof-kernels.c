// SIMD matrix kernels for the Woof worker. All offsets refer to the worker's
// private linear memory. Build with bun bench/build-woof.mjs.
#include <wasm_simd128.h>

// Interleave eight output channels so every lane accumulates a complete
// dot product in input order, including in the autoregressive speech model.
__attribute__((export_name("pack")))
void pack(const signed char *src, signed char *dst, int n, int width) {
    for (int o = 0; o < n; o += 8)
        for (int j = 0; j < width; j++)
            for (int k = 0; k < 8; k++)
                *dst++ = src[(o + k) * width + j];
}

__attribute__((export_name("linear")))
void linear(const signed char *w, const float *x, float *y, int rows,
            int n, int width, const float *scale, const float *bias, int residual) {
    for (int o = 0; o < n; o += 8) {
        for (int t = 0; t < rows; t++) {
            v128_t sum[4] = {0};
            for (int j = 0; j < width; j++) {
                v128_t v = wasm_f64x2_splat(x[t * width + j]);
                v128_t q = wasm_i16x8_load8x8(w + o * width + j * 8);
                v128_t a = wasm_i32x4_extend_low_i16x8(q);
                v128_t b = wasm_i32x4_extend_high_i16x8(q);
                v128_t pairs[] = {a, wasm_i32x4_shuffle(a,a,2,3,0,1),
                                  b, wasm_i32x4_shuffle(b,b,2,3,0,1)};
                #pragma clang loop unroll(full)
                for (int k = 0; k < 4; k++)
                    sum[k] = wasm_f64x2_add(sum[k], wasm_f64x2_mul(v, wasm_f64x2_convert_low_i32x4(pairs[k])));
            }
            double acc[8];
            for (int k = 0; k < 4; k++) wasm_v128_store(acc + k * 2, sum[k]);
            for (int k = 0; k < 8; k++) {
                int i = t * n + o + k;
                y[i] = acc[k] * scale[o+k] + (residual ? y[i] : bias[o+k]);
            }
        }
    }
}

// Pack one output strip into scratch memory. With the first upsampler's
// 6144 columns, walking whole rows in the inner loop thrashes the L1 cache.
__attribute__((export_name("dense")))
void dense(const float *w, const float *x, float *y, int rows, int n, int width, double *strip) {
    for (int o = 0; o < n; o += 8) {
        for (int j = 0; j < width; j++)
            for (int k = 0; k < 8; k++)
                strip[j*8+k] = w[(o+k)*width+j];
        for (int t = 0; t < rows; t += 2) {
            v128_t sum[2][4] = {0};
            for (int j = 0; j < width; j++) {
                #pragma clang loop unroll(full)
                for (int r = 0; r < 2; r++) {
                    v128_t v = wasm_f64x2_splat(x[(t+r)*width+j]);
                    #pragma clang loop unroll(full)
                    for (int k = 0; k < 4; k++) {
                        v128_t block = wasm_v128_load(strip + j*8 + k*2);
                        sum[r][k] = wasm_f64x2_add(sum[r][k], wasm_f64x2_mul(v, block));
                    }
                }
            }
            for (int r = 0; r < 2; r++)
                for (int k = 0; k < 4; k++)
                    wasm_v128_store64_lane(y + (t+r)*n + o + k*2, wasm_f32x4_demote_f64x2_zero(sum[r][k]), 0);
        }
    }
}

// SEANet weights already have contiguous outputs. Reuse each 16-channel
// strip across four timesteps before moving to the next input channel.
__attribute__((export_name("accumulate")))
void accumulate(const float *w, const float *x, float *y, int rows, int n, int width, float *strip) {
    for (int o = 0; o < n; o += 16) {
        for (int j = 0; j < width; j++)
            for (int k = 0; k < 4; k++)
                wasm_v128_store(strip + j*16 + k*4, wasm_v128_load(w + j*n + o + k*4));
        for (int t = 0; t < rows; t += 4) {
            v128_t acc[4][4];
            for (int r = 0; r < 4; r++)
                for (int k = 0; k < 4; k++)
                    acc[r][k] = wasm_v128_load(y + (t+r)*n + o + k*4);
            for (int j = 0; j < width; j++) {
                v128_t block[4];
                for (int k = 0; k < 4; k++)
                    block[k] = wasm_v128_load(strip + j*16 + k*4);
                #pragma clang loop unroll(full)
                for (int r = 0; r < 4; r++) {
                    v128_t v = wasm_f32x4_splat(x[(t+r)*width + j]);
                    #pragma clang loop unroll(full)
                    for (int k = 0; k < 4; k++)
                        acc[r][k] = wasm_f32x4_add(acc[r][k], wasm_f32x4_mul(v, block[k]));
                }
            }
            for (int r = 0; r < 4; r++)
                for (int k = 0; k < 4; k++)
                    wasm_v128_store(y + (t+r)*n + o + k*4, acc[r][k]);
        }
    }
}

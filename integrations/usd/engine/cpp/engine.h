#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct PrevisEngine PrevisEngine;

typedef struct PrevisFrame {
    uint32_t width;
    uint32_t height;
    const uint8_t* rgba_ptr;
    size_t rgba_len;
    double render_ms;
    uint32_t accumulated_frames;
    uint8_t converged;
} PrevisFrame;

typedef struct PrevisPickHit {
    uint8_t hit;
    char prim_path[512];
    double world_pos[3];
    double world_normal[3];
} PrevisPickHit;

PrevisEngine* previs_create(const char* ovrtx_root,
                            const char* ovstage_root,
                            char* err_buf,
                            size_t err_buf_len);

void previs_destroy(PrevisEngine* engine);

int previs_load_usda_string(PrevisEngine* engine,
                            const char* usda_utf8,
                            size_t usda_len,
                            const char* render_product_path,
                            const char* render_var_path,
                            const char* camera_prim_path,
                            double time_code,
                            char* err_buf,
                            size_t err_buf_len);

int previs_set_camera_xform(PrevisEngine* engine,
                            const double matrix16[16],
                            char* err_buf,
                            size_t err_buf_len);

int previs_set_time_code(PrevisEngine* engine,
                         double time_code,
                         char* err_buf,
                         size_t err_buf_len);

int previs_set_selection(PrevisEngine* engine,
                         const char* prim_path_or_null,
                         char* err_buf,
                         size_t err_buf_len);

int previs_render_frame(PrevisEngine* engine,
                        uint32_t steps,
                        PrevisFrame* out_frame,
                        char* err_buf,
                        size_t err_buf_len);

int previs_pick(PrevisEngine* engine,
                float ndc_x,
                float ndc_y,
                uint32_t width,
                uint32_t height,
                PrevisPickHit* out_hit,
                char* err_buf,
                size_t err_buf_len);

#ifdef __cplusplus
}
#endif

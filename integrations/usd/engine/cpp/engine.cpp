#include "engine.h"

#include <ovrtx/ovrtx.h>
#include <ovrtx/ovrtx_config.h>
#include <ovrtx/ovrtx_types.h>
#include <ovstage/ovstage.h>
#include <ovstage/ovstage_config.h>
#include <ovstage/ovstage_population.h>
#include <ovx/path_dictionary/path_dictionary.h>
#include <ovx/path_dictionary/path_dictionary_utils.h>

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <string>
#include <string_view>
#include <vector>

using Clock = std::chrono::steady_clock;

static double ms_since(Clock::time_point t0) {
    return std::chrono::duration<double, std::milli>(Clock::now() - t0).count();
}

static void write_err(char* buf, size_t cap, std::string_view msg) {
    if (!buf || cap == 0) return;
    size_t n = std::min(cap - 1, msg.size());
    std::memcpy(buf, msg.data(), n);
    buf[n] = '\0';
}

static ovx_string_t to_ovx(std::string const& s) {
    return ovx_string_t{s.c_str(), s.size()};
}

static ovx_string_t lit_ovx(char const* s) {
    return ovx_string_t{s, std::strlen(s)};
}

struct PrevisEngine {
    ovrtx_renderer_t* renderer = nullptr;
    ovstage_instance_t* stage = nullptr;
    bool stage_attached = false;
    bool stage_initialized = false;
    bool has_loaded_usd = false;
    bool hierarchy_supported = false;

    ovstage_ordinal_t ordinal = 0;
    ovstage_query_handle_t camera_query = OVSTAGE_INVALID_QUERY_HANDLE;
    ovx_primpath_list_t camera_path_list = OVX_INVALID_PRIMPATH_LIST;

    std::string render_product_path;
    std::string render_var_path;
    std::string camera_prim_path;
    std::string selected_prim;

    std::vector<uint8_t> rgba_buf;
    uint32_t last_width = 0;
    uint32_t last_height = 0;
};

static bool check_ovrtx_status(ovrtx_result_t res, char const* op, char* err, size_t err_len) {
    if (res.status == OVRTX_API_ERROR) {
        ovx_string_t e = ovrtx_get_last_error();
        std::string msg = std::string("ovrtx ") + op + " failed";
        if (e.ptr && e.length > 0) {
            msg += ": ";
            msg.append(e.ptr, e.length);
        }
        write_err(err, err_len, msg);
        return false;
    }
    return true;
}

static bool check_ovrtx_enq(ovrtx_enqueue_result_t res, char const* op, char* err, size_t err_len) {
    if (res.status == OVRTX_API_ERROR) {
        ovx_string_t e = ovrtx_get_last_error();
        std::string msg = std::string("ovrtx ") + op + " failed";
        if (e.ptr && e.length > 0) {
            msg += ": ";
            msg.append(e.ptr, e.length);
        }
        write_err(err, err_len, msg);
        return false;
    }
    return true;
}

static bool wait_ovrtx_op(ovrtx_renderer_t* renderer,
                          ovrtx_enqueue_result_t enq,
                          char const* op,
                          char* err,
                          size_t err_len) {
    if (!check_ovrtx_enq(enq, op, err, err_len)) return false;
    ovrtx_op_wait_result_t wr{};
    auto res = ovrtx_wait_op(renderer, enq.op_index, ovrtx_timeout_infinite, &wr);
    return check_ovrtx_status(res, op, err, err_len);
}

static bool stage_err(ovstage_instance_t* stage,
                      ovstage_api_status_t st,
                      char const* op,
                      char* err,
                      size_t err_len) {
    ovx_string_t e = ovstage_population_get_last_error();
    if ((!e.ptr || e.length == 0) && stage) {
        e = ovstage_get_last_error();
    }
    std::string msg = std::string("ovstage ") + op + " failed (" + std::to_string(static_cast<int>(st)) + ")";
    if (e.ptr && e.length > 0) {
        msg += ": ";
        msg.append(e.ptr, e.length);
    }
    write_err(err, err_len, msg);
    return false;
}

static bool wait_pop(ovstage_instance_t* stage,
                     ovstage_population_enqueue_result_t enq,
                     char const* op,
                     char* err,
                     size_t err_len) {
    if (enq.status != OVSTAGE_OK) return stage_err(stage, enq.status, op, err, err_len);
    ovstage_population_op_wait_result_t wr{};
    auto st = ovstage_population_wait_op(stage, enq.op_index, OVSTAGE_TIMEOUT_INFINITE, &wr);
    if (st != OVSTAGE_OK) return stage_err(stage, st, op, err, err_len);
    if (wr.error_op_id_count > 0) {
        auto e = ovstage_population_get_last_op_error(wr.error_op_ids[0]);
        std::string msg = std::string("ovstage ") + op + " op failed";
        if (e.ptr && e.length > 0) {
            msg += ": ";
            msg.append(e.ptr, e.length);
        }
        write_err(err, err_len, msg);
        return false;
    }
    return true;
}

static bool wait_stage_op(ovstage_instance_t* stage,
                          ovstage_enqueue_result_t enq,
                          char const* op,
                          char* err,
                          size_t err_len) {
    if (enq.status != OVSTAGE_OK) return stage_err(stage, enq.status, op, err, err_len);
    ovstage_op_wait_result_t wr{};
    auto st = ovstage_wait_op(stage, enq.op_index, OVSTAGE_TIMEOUT_INFINITE, &wr);
    ovstage_release_op(stage, enq.op_index);
    if (st != OVSTAGE_OK) return stage_err(stage, st, op, err, err_len);
    if (wr.error_op_id_count > 0) {
        auto e = ovstage_get_last_op_error(stage, wr.error_op_ids[0]);
        std::string msg = std::string("ovstage ") + op + " op failed";
        if (e.ptr && e.length > 0) {
            msg += ": ";
            msg.append(e.ptr, e.length);
        }
        write_err(err, err_len, msg);
        return false;
    }
    return true;
}

static bool commit_ordinal(PrevisEngine* eng, char* err, size_t err_len) {
    ovstage_write_floor_desc_t wf{};
    wf.ordinal = eng->ordinal;
    wf.scope = OVSTAGE_SCOPE_ALL;
    return wait_stage_op(eng->stage, ovstage_advance_write_floor(eng->stage, &wf), "advance_write_floor", err, err_len);
}

static void release_camera_query(PrevisEngine* eng) {
    if (!eng || !eng->stage) return;
    if (eng->camera_query != OVSTAGE_INVALID_QUERY_HANDLE) {
        auto enq = ovstage_release_query(eng->stage, eng->camera_query);
        if (enq.status == OVSTAGE_OK) {
            ovstage_op_wait_result_t wr{};
            ovstage_wait_op(eng->stage, enq.op_index, OVSTAGE_TIMEOUT_INFINITE, &wr);
            ovstage_release_op(eng->stage, enq.op_index);
        }
        eng->camera_query = OVSTAGE_INVALID_QUERY_HANDLE;
    }
    if (eng->camera_path_list != OVX_INVALID_PRIMPATH_LIST) {
        auto* dict = ovstage_get_path_dictionary(eng->stage);
        if (dict) {
            path_dictionary_release_path_list_reference(dict, eng->camera_path_list);
        }
        eng->camera_path_list = OVX_INVALID_PRIMPATH_LIST;
    }
}

static ovrtx_render_var_output_handle_t find_render_var(ovrtx_render_product_set_outputs_t const& outputs,
                                                        std::string_view target) {
    for (size_t i = 0; i < outputs.output_count; ++i) {
        auto const& po = outputs.outputs[i];
        for (size_t f = 0; f < po.output_frame_count; ++f) {
            auto const& fr = po.output_frames[f];
            for (size_t v = 0; v < fr.render_var_count; ++v) {
                auto const& rv = fr.output_render_vars[v];
                if (rv.render_var_path.ptr &&
                    std::string_view(rv.render_var_path.ptr, rv.render_var_path.length) == target) {
                    return rv.output_handle;
                }
            }
        }
    }
    return OVRTX_INVALID_RENDER_VAR_OUTPUT_HANDLE;
}

static DLTensor const* find_tensor(ovrtx_render_var_output_t const& out, std::string_view name) {
    for (size_t i = 0; i < out.num_tensors; ++i) {
        auto const& t = out.tensors[i];
        if (t.name && t.name->ptr && std::string_view(t.name->ptr, t.name->length) == name) {
            return t.dl;
        }
    }
    return nullptr;
}

static DLTensor const* find_param(ovrtx_render_var_output_t const& out, std::string_view name) {
    for (size_t i = 0; i < out.num_params; ++i) {
        auto const& p = out.params[i];
        if (p.name.ptr && std::string_view(p.name.ptr, p.name.length) == name) {
            return &p.dl;
        }
    }
    return nullptr;
}

static std::string resolve_primpath_string(path_dictionary_instance_t* dict, ovx_primpath_t pid) {
    if (!dict || !ovx_primpath_is_valid(pid)) return {};
    ovx_token_t tokens[64]{};
    ovx_token_t* per_path[1]{};
    size_t num_tokens[1]{};
    size_t processed = 0;
    if (path_dictionary_get_tokens_from_paths(dict, &pid, 1, tokens, 64, per_path, num_tokens, &processed).status != OVX_API_SUCCESS ||
        processed == 0 || num_tokens[0] == 0) {
        return {};
    }
    std::vector<ovx_string_t> strs(num_tokens[0]);
    if (path_dictionary_get_strings_from_tokens(dict, per_path[0], num_tokens[0], strs.data()).status != OVX_API_SUCCESS) {
        return {};
    }
    std::string out;
    for (size_t i = 0; i < strs.size(); ++i) {
        if (strs[i].ptr && strs[i].length > 0) {
            out.push_back('/');
            out.append(strs[i].ptr, strs[i].length);
        }
    }
    return out;
}

extern "C" PrevisEngine* previs_create(const char* ovrtx_root,
                                       const char* ovstage_root,
                                       char* err_buf,
                                       size_t err_buf_len) {
    auto* eng = new PrevisEngine();

    ovrtx_library_telemetry_opt_out();

    std::string ovrtx_root_str = ovrtx_root ? ovrtx_root : "";
    ovrtx_config_t rtx_cfg{};
    ovrtx_config_entry_t rtx_entries[1];
    if (!ovrtx_root_str.empty()) {
        rtx_entries[0] = ovrtx_config_entry_binary_package_root_path(to_ovx(ovrtx_root_str));
        rtx_cfg.entries = rtx_entries;
        rtx_cfg.entry_count = 1;
    }

    if (!check_ovrtx_status(ovrtx_register_schema_paths(&rtx_cfg), "register_schema_paths", err_buf, err_buf_len)) {
        previs_destroy(eng);
        return nullptr;
    }

    if (!check_ovrtx_status(ovrtx_create_renderer(&rtx_cfg, &eng->renderer), "create_renderer", err_buf, err_buf_len)) {
        previs_destroy(eng);
        return nullptr;
    }

    std::string ovstage_root_str = ovstage_root ? ovstage_root : "";
    ovstage_config_t st_cfg{};
    ovstage_config_entry_t st_entries[1];
    if (!ovstage_root_str.empty()) {
        st_entries[0] = ovstage_config_entry_binary_package_root_path(to_ovx(ovstage_root_str));
        st_cfg.entries = st_entries;
        st_cfg.entry_count = 1;
    }

    auto st = ovstage_initialize(&st_cfg);
    if (st != OVSTAGE_OK) {
        stage_err(nullptr, st, "initialize", err_buf, err_buf_len);
        previs_destroy(eng);
        return nullptr;
    }
    eng->stage_initialized = true;

    ovstage_instance_desc_t desc{};
    desc.name = "codenomad-usd-previs";
    st = ovstage_create_instance(&desc, &eng->stage);
    if (st != OVSTAGE_OK) {
        stage_err(eng->stage, st, "create_instance", err_buf, err_buf_len);
        previs_destroy(eng);
        return nullptr;
    }

    if (!check_ovrtx_status(ovrtx_attach_ovstage(eng->renderer, eng->stage), "attach_ovstage", err_buf, err_buf_len)) {
        previs_destroy(eng);
        return nullptr;
    }
    eng->stage_attached = true;

    const ovstage_hierarchy_computation_model_desc_t* models = nullptr;
    size_t model_count = 0;
    if (ovstage_get_hierarchy_computation_models(eng->stage, &models, &model_count) == OVSTAGE_OK) {
        for (size_t i = 0; i < model_count; ++i) {
            if (models[i].model_id == OVSTAGE_HIERARCHY_COMPUTATION_MODEL_CPU_INCREMENTAL) {
                eng->hierarchy_supported = true;
                break;
            }
        }
    }

    // Configure group 1 selection outline (amber/orange highlight)
    uint8_t grp_id = 1;
    ovrtx_selection_group_style_t style{};
    style.outline_color[0] = 1.0f;
    style.outline_color[1] = 0.62f;
    style.outline_color[2] = 0.14f;
    style.outline_color[3] = 1.0f;
    style.fill_color[0] = 1.0f;
    style.fill_color[1] = 0.62f;
    style.fill_color[2] = 0.14f;
    style.fill_color[3] = 0.12f;
    style.outline_width = 2.0f;
    auto sel_res = ovrtx_set_selection_group_styles(eng->renderer, &grp_id, &style, 1);
    if (sel_res.status != OVRTX_API_ERROR) {
        ovrtx_op_wait_result_t wr{};
        ovrtx_wait_op(eng->renderer, sel_res.op_index, ovrtx_timeout_infinite, &wr);
    }

    return eng;
}

extern "C" void previs_destroy(PrevisEngine* eng) {
    if (!eng) return;
    release_camera_query(eng);
    if (eng->stage_attached && eng->renderer) {
        ovrtx_detach_ovstage(eng->renderer);
        eng->stage_attached = false;
    }
    if (eng->renderer) {
        ovrtx_destroy_renderer(eng->renderer);
        eng->renderer = nullptr;
    }
    if (eng->stage) {
        ovstage_destroy_instance(eng->stage);
        eng->stage = nullptr;
    }
    if (eng->stage_initialized) {
        ovstage_shutdown();
        eng->stage_initialized = false;
    }
    delete eng;
}

extern "C" int previs_load_usda_string(PrevisEngine* eng,
                                       const char* usda_utf8,
                                       size_t usda_len,
                                       const char* render_product_path,
                                       const char* render_var_path,
                                       const char* camera_prim_path,
                                       double time_code,
                                       char* err_buf,
                                       size_t err_buf_len) {
    if (!eng || !usda_utf8) {
        write_err(err_buf, err_buf_len, "invalid argument");
        return 1;
    }

    release_camera_query(eng);

    if (eng->has_loaded_usd) {
        if (!wait_pop(eng->stage, ovstage_population_reset_usd(eng->stage), "reset_usd", err_buf, err_buf_len)) {
            return 1;
        }
        eng->ordinal += 1;
        if (!wait_pop(eng->stage, ovstage_population_apply_usd_changes(eng->stage, eng->ordinal), "apply_reset", err_buf, err_buf_len)) {
            return 1;
        }
    }

    eng->ordinal += 1;
    ovx_string_t usda_str{usda_utf8, usda_len};
    auto pop = ovstage_population_open_usd_from_string(
        eng->stage, usda_str, eng->ordinal, time_code, OVSTAGE_POPULATION_DOMAIN_RENDERING);
    if (!wait_pop(eng->stage, pop, "open_usd_from_string", err_buf, err_buf_len)) {
        return 1;
    }

    if (!commit_ordinal(eng, err_buf, err_buf_len)) {
        return 1;
    }

    eng->has_loaded_usd = true;
    eng->render_product_path = render_product_path ? render_product_path : "";
    eng->render_var_path = render_var_path ? render_var_path : "";
    eng->camera_prim_path = camera_prim_path ? camera_prim_path : "";
    eng->selected_prim.clear();

    if (!eng->camera_prim_path.empty()) {
        auto* dict = ovstage_get_path_dictionary(eng->stage);
        if (dict) {
            ovx_string_t cam_s = to_ovx(eng->camera_prim_path);
            if (path_dictionary_create_path_list_from_strings(dict, &cam_s, 1, &eng->camera_path_list).status == OVX_API_SUCCESS) {
                ovstage_query_from_path_list(eng->stage, eng->camera_path_list, &eng->camera_query);
            }
        }
    }

    return 0;
}

extern "C" int previs_set_camera_xform(PrevisEngine* eng,
                                       const double matrix16[16],
                                       char* err_buf,
                                       size_t err_buf_len) {
    if (!eng || !matrix16 || eng->camera_query == OVSTAGE_INVALID_QUERY_HANDLE) {
        write_err(err_buf, err_buf_len, "camera query not ready");
        return 1;
    }

    eng->ordinal += 1;

    int64_t shape[1] = {1};
    DLTensor mat_dl{};
    mat_dl.data = const_cast<double*>(matrix16);
    mat_dl.device = {kDLCPU, 0};
    mat_dl.ndim = 1;
    mat_dl.shape = shape;
    mat_dl.dtype = {kDLFloat, 64, 16};

    ovstage_write_data_t mat_write{};
    mat_write.tensors = &mat_dl;
    mat_write.tensor_count = 1;
    mat_write.semantic = OVSTAGE_SEMANTIC_MATRIX;

    ovx_token_or_string_t attr_xform{};
    attr_xform.string = lit_ovx("omni:xform");
    if (!wait_stage_op(eng->stage,
                       ovstage_write_attribute(eng->stage, eng->camera_query, attr_xform, eng->ordinal, mat_write, OVSTAGE_PRIM_MODE_UPSERT),
                       "write_camera_xform", err_buf, err_buf_len)) {
        return 1;
    }

    return commit_ordinal(eng, err_buf, err_buf_len) ? 0 : 1;
}

extern "C" int previs_set_time_code(PrevisEngine* eng,
                                    double time_code,
                                    char* err_buf,
                                    size_t err_buf_len) {
    if (!eng || !eng->has_loaded_usd) {
        write_err(err_buf, err_buf_len, "no stage loaded");
        return 1;
    }
    eng->ordinal += 1;
    if (!wait_pop(eng->stage,
                  ovstage_population_apply_usd_time(eng->stage, eng->ordinal, time_code),
                  "apply_usd_time", err_buf, err_buf_len)) {
        return 1;
    }
    return commit_ordinal(eng, err_buf, err_buf_len) ? 0 : 1;
}

extern "C" int previs_set_selection(PrevisEngine* eng,
                                    const char* prim_path_or_null,
                                    char* err_buf,
                                    size_t err_buf_len) {
    if (!eng || !eng->renderer) return 1;
    if (!eng->selected_prim.empty()) {
        ovx_string_t prev = to_ovx(eng->selected_prim);
        uint8_t zero = 0;
        wait_ovrtx_op(eng->renderer,
                      ovrtx_set_selection_outline_group_strings(eng->renderer, &prev, 1, &zero),
                      "clear_selection", err_buf, err_buf_len);
        eng->selected_prim.clear();
    }
    if (prim_path_or_null && prim_path_or_null[0] != '\0') {
        eng->selected_prim = prim_path_or_null;
        ovx_string_t cur = to_ovx(eng->selected_prim);
        uint8_t grp = 1;
        if (!wait_ovrtx_op(eng->renderer,
                           ovrtx_set_selection_outline_group_strings(eng->renderer, &cur, 1, &grp),
                           "set_selection", err_buf, err_buf_len)) {
            return 1;
        }
    }
    return 0;
}

extern "C" int previs_render_frame(PrevisEngine* eng,
                                   uint32_t steps,
                                   PrevisFrame* out_frame,
                                   char* err_buf,
                                   size_t err_buf_len) {
    if (!eng || !out_frame || !eng->has_loaded_usd) {
        write_err(err_buf, err_buf_len, "engine not loaded");
        return 1;
    }
    if (steps == 0) steps = 1;

    auto t0 = Clock::now();
    ovrtx_render_product_set_t rps{};
    ovx_string_t rp_str = to_ovx(eng->render_product_path);
    rps.render_products = &rp_str;
    rps.num_render_products = 1;

    ovrtx_step_result_handle_t last_handle{};
    bool has_handle = false;

    for (uint32_t s = 0; s < steps; ++s) {
        if (has_handle) {
            ovrtx_destroy_results(eng->renderer, last_handle);
            has_handle = false;
        }
        auto enq = ovrtx_step_with_stage(eng->renderer, rps, 1.0 / 60.0, eng->ordinal, &last_handle);
        if (!check_ovrtx_enq(enq, "step_with_stage", err_buf, err_buf_len)) {
            return 1;
        }
        has_handle = true;
        ovrtx_op_wait_result_t wr{};
        if (!check_ovrtx_status(ovrtx_wait_op(eng->renderer, enq.op_index, ovrtx_timeout_infinite, &wr),
                                "wait_op", err_buf, err_buf_len)) {
            ovrtx_destroy_results(eng->renderer, last_handle);
            return 1;
        }
    }

    ovrtx_render_product_set_outputs_t outputs{};
    if (!check_ovrtx_status(ovrtx_fetch_results(eng->renderer, last_handle, ovrtx_timeout_infinite, &outputs),
                            "fetch_results", err_buf, err_buf_len)) {
        ovrtx_destroy_results(eng->renderer, last_handle);
        return 1;
    }

    uint32_t acc_frames = 0;
    uint8_t converged = 0;
    if (outputs.output_count > 0 && outputs.outputs[0].output_frame_count > 0) {
        auto const& acc = outputs.outputs[0].output_frames[0].accumulation_status;
        acc_frames = acc.progression;
        converged = acc.converged ? 1 : 0;
    }

    auto var_handle = find_render_var(outputs, eng->render_var_path);
    if (var_handle == OVRTX_INVALID_RENDER_VAR_OUTPUT_HANDLE) {
        ovrtx_destroy_results(eng->renderer, last_handle);
        write_err(err_buf, err_buf_len, "render var not found: " + eng->render_var_path);
        return 1;
    }

    ovrtx_map_output_description_t md{};
    md.device_type = OVRTX_MAP_DEVICE_TYPE_CPU;
    ovrtx_render_var_output_t mapped{};
    if (!check_ovrtx_status(ovrtx_map_render_var_output(eng->renderer, var_handle, &md, ovrtx_timeout_infinite, &mapped),
                            "map_render_var_output", err_buf, err_buf_len)) {
        ovrtx_destroy_results(eng->renderer, last_handle);
        return 1;
    }

    if (mapped.num_tensors < 1 || !mapped.tensors[0].dl || mapped.tensors[0].dl->ndim != 3) {
        ovrtx_cuda_sync_t no_sync{};
        ovrtx_unmap_render_var_output(eng->renderer, mapped.map_handle, no_sync);
        ovrtx_destroy_results(eng->renderer, last_handle);
        write_err(err_buf, err_buf_len, "unexpected color tensor layout");
        return 1;
    }

    DLTensor const& tensor = *mapped.tensors[0].dl;
    uint32_t h = static_cast<uint32_t>(tensor.shape[0]);
    uint32_t w = static_cast<uint32_t>(tensor.shape[1]);
    size_t bytes = static_cast<size_t>(w) * static_cast<size_t>(h) * 4;
    eng->rgba_buf.resize(bytes);
    std::memcpy(eng->rgba_buf.data(), tensor.data, bytes);
    eng->last_width = w;
    eng->last_height = h;

    ovrtx_cuda_sync_t no_sync{};
    ovrtx_unmap_render_var_output(eng->renderer, mapped.map_handle, no_sync);
    ovrtx_destroy_results(eng->renderer, last_handle);

    out_frame->width = w;
    out_frame->height = h;
    out_frame->rgba_ptr = eng->rgba_buf.data();
    out_frame->rgba_len = eng->rgba_buf.size();
    out_frame->render_ms = ms_since(t0);
    out_frame->accumulated_frames = acc_frames;
    out_frame->converged = converged;
    return 0;
}

extern "C" int previs_pick(PrevisEngine* eng,
                           float ndc_x,
                           float ndc_y,
                           uint32_t width,
                           uint32_t height,
                           PrevisPickHit* out_hit,
                           char* err_buf,
                           size_t err_buf_len) {
    if (!eng || !out_hit || !eng->has_loaded_usd) {
        write_err(err_buf, err_buf_len, "engine not loaded");
        return 1;
    }
    std::memset(out_hit, 0, sizeof(*out_hit));

    float w = static_cast<float>(width > 0 ? width : (eng->last_width > 0 ? eng->last_width : 1280));
    float h = static_cast<float>(height > 0 ? height : (eng->last_height > 0 ? eng->last_height : 720));
    float px = std::clamp(ndc_x, 0.0f, 1.0f) * w;
    float py = std::clamp(ndc_y, 0.0f, 1.0f) * h;
    float x0 = std::floor(px) / w;
    float y0 = std::floor(py) / h;
    float x1 = std::min(1.0f, (std::floor(px) + 1.0f) / w);
    float y1 = std::min(1.0f, (std::floor(py) + 1.0f) / h);

    ovrtx_pick_query_desc_t pdesc{};
    pdesc.render_product_path = to_ovx(eng->render_product_path);
    pdesc.left_ndc = x0;
    pdesc.top_ndc = y0;
    pdesc.right_ndc = x1;
    pdesc.bottom_ndc = y1;
    pdesc.flags = OVRTX_PICK_FLAG_INCLUDE_TRACKED_INFO;

    if (!check_ovrtx_enq(ovrtx_enqueue_pick_query(eng->renderer, &pdesc), "enqueue_pick_query", err_buf, err_buf_len)) {
        return 1;
    }

    ovrtx_render_product_set_t rps{};
    ovx_string_t rp_str = to_ovx(eng->render_product_path);
    rps.render_products = &rp_str;
    rps.num_render_products = 1;

    ovrtx_step_result_handle_t sh{};
    auto enq = ovrtx_step_with_stage(eng->renderer, rps, 1.0 / 60.0, eng->ordinal, &sh);
    if (!check_ovrtx_enq(enq, "step_pick", err_buf, err_buf_len)) {
        return 1;
    }
    ovrtx_op_wait_result_t wr{};
    if (!check_ovrtx_status(ovrtx_wait_op(eng->renderer, enq.op_index, ovrtx_timeout_infinite, &wr),
                            "wait_pick", err_buf, err_buf_len)) {
        ovrtx_destroy_results(eng->renderer, sh);
        return 1;
    }

    ovrtx_render_product_set_outputs_t outputs{};
    if (!check_ovrtx_status(ovrtx_fetch_results(eng->renderer, sh, ovrtx_timeout_infinite, &outputs),
                            "fetch_pick", err_buf, err_buf_len)) {
        ovrtx_destroy_results(eng->renderer, sh);
        return 1;
    }

    auto pick_handle = find_render_var(outputs, OVRTX_RENDER_VAR_PICK_HIT);
    if (pick_handle == OVRTX_INVALID_RENDER_VAR_OUTPUT_HANDLE) {
        ovrtx_destroy_results(eng->renderer, sh);
        return 0; // miss / no pick hit output
    }

    ovrtx_map_output_description_t md{};
    md.device_type = OVRTX_MAP_DEVICE_TYPE_CPU;
    ovrtx_render_var_output_t mapped{};
    if (!check_ovrtx_status(ovrtx_map_render_var_output(eng->renderer, pick_handle, &md, ovrtx_timeout_infinite, &mapped),
                            "map_pick", err_buf, err_buf_len)) {
        ovrtx_destroy_results(eng->renderer, sh);
        return 1;
    }

    auto const* magic_p = find_param(mapped, "magic");
    auto const* ver_p = find_param(mapped, "version");
    auto const* count_p = find_param(mapped, "hitCount");
    uint32_t magic = (magic_p && magic_p->data) ? *static_cast<uint32_t const*>(magic_p->data) : 0;
    uint32_t ver = (ver_p && ver_p->data) ? *static_cast<uint32_t const*>(ver_p->data) : 0;
    uint32_t hits = (count_p && count_p->data) ? *static_cast<uint32_t const*>(count_p->data) : 0;

    if (magic == OVRTX_PICK_HIT_MAGIC && ver == OVRTX_PICK_HIT_VERSION && hits > 0) {
        auto const* prim_t = find_tensor(mapped, "primPath");
        if (prim_t && prim_t->data) {
            auto const* ids = static_cast<ovx_primpath_t const*>(prim_t->data);
            ovx_primpath_t pid = ids[0];
            path_dictionary_instance_t dict{};
            if (ovrtx_get_path_dictionary(eng->renderer, &dict).status == OVRTX_API_SUCCESS) {
                std::string resolved = resolve_primpath_string(&dict, pid);
                if (!resolved.empty()) {
                    size_t n = std::min(sizeof(out_hit->prim_path) - 1, resolved.size());
                    std::memcpy(out_hit->prim_path, resolved.data(), n);
                    out_hit->prim_path[n] = '\0';
                    out_hit->hit = 1;
                }
            }
        }

        auto const* pos_t = find_tensor(mapped, "worldPositionM");
        if (pos_t && pos_t->data) {
            if (pos_t->dtype.code == kDLFloat && pos_t->dtype.bits == 64) {
                auto const* p = static_cast<double const*>(pos_t->data);
                out_hit->world_pos[0] = p[0];
                out_hit->world_pos[1] = p[1];
                out_hit->world_pos[2] = p[2];
            } else if (pos_t->dtype.code == kDLFloat && pos_t->dtype.bits == 32) {
                auto const* p = static_cast<float const*>(pos_t->data);
                out_hit->world_pos[0] = p[0];
                out_hit->world_pos[1] = p[1];
                out_hit->world_pos[2] = p[2];
            }
        }

        auto const* nrm_t = find_tensor(mapped, "worldNormal");
        if (nrm_t && nrm_t->data) {
            if (nrm_t->dtype.code == kDLFloat && nrm_t->dtype.bits == 64) {
                auto const* n = static_cast<double const*>(nrm_t->data);
                out_hit->world_normal[0] = n[0];
                out_hit->world_normal[1] = n[1];
                out_hit->world_normal[2] = n[2];
            } else if (nrm_t->dtype.code == kDLFloat && nrm_t->dtype.bits == 32) {
                auto const* n = static_cast<float const*>(nrm_t->data);
                out_hit->world_normal[0] = n[0];
                out_hit->world_normal[1] = n[1];
                out_hit->world_normal[2] = n[2];
            }
        }
    }

    ovrtx_cuda_sync_t no_sync{};
    ovrtx_unmap_render_var_output(eng->renderer, mapped.map_handle, no_sync);
    ovrtx_destroy_results(eng->renderer, sh);
    return 0;
}

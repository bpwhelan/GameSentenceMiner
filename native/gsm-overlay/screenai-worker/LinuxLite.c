#include "UnixLite.h"
#include <asm/prctl.h>
#include <dlfcn.h>
#include <sys/syscall.h>
#include <unistd.h>

// Resolve the downloaded Chrome component before starting any worker threads.
// A link-time dependency would cause linuxdeploy to pull it into the AppImage.
#define SCREENAI_FUNCTIONS(X) \
    X(void *, TfLiteModelCreate, (const void *data, size_t size), (data, size)) \
    X(void, TfLiteModelDelete, (void *model), (model)) \
    X(void *, TfLiteInterpreterOptionsCreate, (void), ()) \
    X(void, TfLiteInterpreterOptionsDelete, (void *options), (options)) \
    X(void, TfLiteInterpreterOptionsSetNumThreads, (void *options, int32_t threads), (options, threads)) \
    X(void, TfLiteInterpreterOptionsAddDelegate, (void *options, void *delegate), (options, delegate)) \
    X(void *, TfLiteXNNPackDelegateCreate, (const void *options), (options)) \
    X(void, TfLiteXNNPackDelegateDelete, (void *delegate), (delegate)) \
    X(void *, TfLiteInterpreterCreate, (void *model, void *options), (model, options)) \
    X(void, TfLiteInterpreterDelete, (void *interpreter), (interpreter)) \
    X(int32_t, TfLiteInterpreterResizeInputTensor, (void *interpreter, int32_t index, const int32_t *dims, int32_t count), (interpreter, index, dims, count)) \
    X(int32_t, TfLiteInterpreterAllocateTensors, (void *interpreter), (interpreter)) \
    X(int32_t, TfLiteInterpreterInvoke, (void *interpreter), (interpreter)) \
    X(int32_t, TfLiteInterpreterGetInputTensorCount, (void *interpreter), (interpreter)) \
    X(int32_t, TfLiteInterpreterGetOutputTensorCount, (void *interpreter), (interpreter)) \
    X(void *, TfLiteInterpreterGetInputTensor, (void *interpreter, int32_t index), (interpreter, index)) \
    X(void *, TfLiteInterpreterGetOutputTensor, (void *interpreter, int32_t index), (interpreter, index)) \
    X(void *, TfLiteTensorData, (void *tensor), (tensor)) \
    X(size_t, TfLiteTensorByteSize, (void *tensor), (tensor)) \
    X(int32_t, TfLiteTensorType, (void *tensor), (tensor)) \
    X(int32_t, TfLiteTensorNumDims, (void *tensor), (tensor)) \
    X(int32_t, TfLiteTensorDim, (void *tensor, int32_t index), (tensor, index)) \
    X(const char *, TfLiteVersion, (void), ()) \
    X(GSMXNNOptions, TfLiteXNNPackDelegateOptionsDefault, (void), ())

#define FORWARD(result, name, parameters, arguments) \
    static __typeof__(&name) target_##name; \
    result name parameters { return target_##name arguments; }
SCREENAI_FUNCTIONS(FORWARD)
#undef FORWARD

const char *gsm_screenai_load_library(const char *path) {
    // Chrome's TensorFlow Lite can select AMX on capable CPUs. Linux requires
    // each new process to request access to the AMX tile data state first.
    const unsigned long xfeature_tile_data = 18;
    (void)syscall(SYS_arch_prctl, ARCH_REQ_XCOMP_PERM, xfeature_tile_data);

    // Keep the component loaded for the lifetime of this worker.
    // The Chrome build leaves optional, unused function imports unresolved.
    void *library = dlopen(path, RTLD_LAZY | RTLD_LOCAL);
    if (!library) return dlerror();

#define LOAD(result, name, parameters, arguments) \
    target_##name = (__typeof__(target_##name))dlsym(library, #name); \
    if (!target_##name) return "Missing ScreenAI symbol " #name;
    SCREENAI_FUNCTIONS(LOAD)
#undef LOAD
    return NULL;
}

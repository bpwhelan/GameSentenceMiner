#include <stdint.h>
#include <stddef.h>
void *TfLiteModelCreate(const void *, size_t);
void TfLiteModelDelete(void *);
void *TfLiteInterpreterOptionsCreate(void);
void TfLiteInterpreterOptionsDelete(void *);
void TfLiteInterpreterOptionsSetNumThreads(void *, int32_t);
void TfLiteInterpreterOptionsAddDelegate(void *, void *);
void *TfLiteXNNPackDelegateCreate(const void *);
void TfLiteXNNPackDelegateDelete(void *);
void *TfLiteInterpreterCreate(void *, void *);
void TfLiteInterpreterDelete(void *);
int32_t TfLiteInterpreterResizeInputTensor(void *, int32_t, const int32_t *, int32_t);
int32_t TfLiteInterpreterAllocateTensors(void *);
int32_t TfLiteInterpreterInvoke(void *);
int32_t TfLiteInterpreterGetInputTensorCount(void *);
int32_t TfLiteInterpreterGetOutputTensorCount(void *);
void *TfLiteInterpreterGetInputTensor(void *, int32_t);
void *TfLiteInterpreterGetOutputTensor(void *, int32_t);
void *TfLiteTensorData(void *);
size_t TfLiteTensorByteSize(void *);
int32_t TfLiteTensorType(void *);
int32_t TfLiteTensorNumDims(void *);
int32_t TfLiteTensorDim(void *, int32_t);

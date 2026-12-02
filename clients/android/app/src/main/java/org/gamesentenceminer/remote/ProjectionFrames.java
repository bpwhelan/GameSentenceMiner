package org.gamesentenceminer.remote;

import android.graphics.SurfaceTexture;
import android.opengl.*;
import android.os.Handler;
import android.os.Looper;
import android.view.Surface;
import java.nio.*;
import java.util.concurrent.atomic.AtomicBoolean;

/** Keep the most recent projected texture on the GPU. Static dialogue still needs timed
 * video samples so MP4 fragments carrying ongoing game audio can reach the host. */
final class ProjectionFrames implements AutoCloseable {
    private EGLDisplay display = EGL14.EGL_NO_DISPLAY;
    private EGLContext context = EGL14.EGL_NO_CONTEXT;
    private EGLSurface output = EGL14.EGL_NO_SURFACE;
    private SurfaceTexture texture;
    private Surface capture;
    private final AtomicBoolean pending = new AtomicBoolean();
    private final float[] transform = new float[16];
    private int matrix;
    private long lastFrame;

    Surface start(Surface encoder, int width, int height) {
        display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY);
        int[] value = new int[1];
        require(EGL14.eglInitialize(display, value, 0, value, 0));
        EGLConfig[] configs = new EGLConfig[1];
        int[] attributes = {EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
                EGL14.EGL_SURFACE_TYPE, EGL14.EGL_WINDOW_BIT, EGL14.EGL_RED_SIZE, 8,
                EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8, 0x3142 /* EGL_RECORDABLE_ANDROID */, 1, EGL14.EGL_NONE};
        require(EGL14.eglChooseConfig(display, attributes, 0, configs, 0, 1, value, 0) && value[0] > 0);
        context = EGL14.eglCreateContext(display, configs[0], EGL14.EGL_NO_CONTEXT,
                new int[]{EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE}, 0);
        output = EGL14.eglCreateWindowSurface(display, configs[0], encoder, new int[]{EGL14.EGL_NONE}, 0);
        require(EGL14.eglMakeCurrent(display, output, output, context));
        int program = GLES20.glCreateProgram();
        attach(program, GLES20.GL_VERTEX_SHADER, "attribute vec2 pos; uniform mat4 matrix; varying vec2 uv;"
                + "void main(){gl_Position=vec4(pos,0.,1.);uv=(matrix*vec4(pos*.5+.5,0.,1.)).xy;}");
        attach(program, GLES20.GL_FRAGMENT_SHADER, "#extension GL_OES_EGL_image_external : require\n"
                + "precision mediump float; uniform samplerExternalOES frame; varying vec2 uv;"
                + "void main(){gl_FragColor=texture2D(frame,uv);}");
        GLES20.glLinkProgram(program);
        GLES20.glGetProgramiv(program, GLES20.GL_LINK_STATUS, value, 0);
        if (value[0] == 0) throw new IllegalStateException(GLES20.glGetProgramInfoLog(program));
        GLES20.glUseProgram(program);
        matrix = GLES20.glGetUniformLocation(program, "matrix");
        int pos = GLES20.glGetAttribLocation(program, "pos");
        FloatBuffer quad = ByteBuffer.allocateDirect(32).order(ByteOrder.nativeOrder()).asFloatBuffer();
        quad.put(new float[]{-1,-1, 1,-1, -1,1, 1,1}).position(0);
        // Upload once. A GL buffer owns the vertices for the lifetime of this context.
        GLES20.glGenBuffers(1, value, 0);
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, value[0]);
        GLES20.glBufferData(GLES20.GL_ARRAY_BUFFER, 32, quad, GLES20.GL_STATIC_DRAW);
        GLES20.glEnableVertexAttribArray(pos);
        GLES20.glVertexAttribPointer(pos, 2, GLES20.GL_FLOAT, false, 0, 0);
        GLES20.glViewport(0, 0, width, height);
        GLES20.glGenTextures(1, value, 0);
        int target = GLES11Ext.GL_TEXTURE_EXTERNAL_OES;
        GLES20.glBindTexture(target, value[0]);
        GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE);
        GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE);
        texture = new SurfaceTexture(value[0]);
        texture.setDefaultBufferSize(width, height);
        texture.setOnFrameAvailableListener(unused -> pending.set(true), new Handler(Looper.getMainLooper()));
        capture = new Surface(texture);
        return capture;
    }

    void draw() {
        long now = System.nanoTime();
        if (now - lastFrame < 33_333_333) return;
        if (pending.getAndSet(false)) {
            texture.updateTexImage();
            texture.getTransformMatrix(transform);
        } else if (lastFrame == 0) {
            return;
        }
        GLES20.glUniformMatrix4fv(matrix, 1, false, transform, 0);
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);
        EGLExt.eglPresentationTimeANDROID(display, output, now);
        require(EGL14.eglSwapBuffers(display, output));
        lastFrame = now;
    }

    private static void attach(int program, int type, String source) {
        int shader = GLES20.glCreateShader(type);
        GLES20.glShaderSource(shader, source);
        GLES20.glCompileShader(shader);
        int[] status = new int[1];
        GLES20.glGetShaderiv(shader, GLES20.GL_COMPILE_STATUS, status, 0);
        if (status[0] == 0) throw new IllegalStateException(GLES20.glGetShaderInfoLog(shader));
        GLES20.glAttachShader(program, shader);
        GLES20.glDeleteShader(shader);
    }

    private static void require(boolean ok) {
        if (!ok) throw new IllegalStateException("Android could not render the capture surface: " + EGL14.eglGetError());
    }

    public void close() {
        if (capture != null) capture.release();
        if (texture != null) texture.release();
        if (display == EGL14.EGL_NO_DISPLAY) return;
        EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
        if (output != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(display, output);
        if (context != EGL14.EGL_NO_CONTEXT) EGL14.eglDestroyContext(display, context);
        EGL14.eglReleaseThread();
        EGL14.eglTerminate(display);
    }
}

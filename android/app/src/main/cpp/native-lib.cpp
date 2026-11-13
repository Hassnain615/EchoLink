// JNI bridge that runs the EchoLink engine on the embedded Node.js runtime (nodejs-mobile).
#include <jni.h>
#include <string>
#include <cstdlib>
#include <cstring>
#include <pthread.h>
#include <unistd.h>
#include <android/log.h>
#include "node.h"

namespace {

int pipe_stdout[2];
int pipe_stderr[2];
pthread_t thread_stdout;
pthread_t thread_stderr;
const char *TAG = "EchoLinkEngine";

void *pump(void *arg) {
    int fd = *static_cast<int *>(arg);
    int prio = (fd == pipe_stderr[0]) ? ANDROID_LOG_ERROR : ANDROID_LOG_INFO;
    char buf[2048];
    ssize_t n;
    while ((n = read(fd, buf, sizeof(buf) - 1)) > 0) {
        if (buf[n - 1] == '\n') n--;
        buf[n] = 0;
        __android_log_write(prio, TAG, buf);
    }
    return nullptr;
}

/** Send the engine's console output to logcat (adb logcat -s EchoLinkEngine). */
void redirect_output() {
    setvbuf(stdout, nullptr, _IOLBF, 0);
    setvbuf(stderr, nullptr, _IONBF, 0);
    if (pipe(pipe_stdout) == 0) {
        dup2(pipe_stdout[1], STDOUT_FILENO);
        pthread_create(&thread_stdout, nullptr, pump, &pipe_stdout[0]);
        pthread_detach(thread_stdout);
    }
    if (pipe(pipe_stderr) == 0) {
        dup2(pipe_stderr[1], STDERR_FILENO);
        pthread_create(&thread_stderr, nullptr, pump, &pipe_stderr[0]);
        pthread_detach(thread_stderr);
    }
}

}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_app_echolink_NodeBridge_startNodeWithArguments(JNIEnv *env, jclass /*clazz*/, jobjectArray arguments) {
    jsize argc = env->GetArrayLength(arguments);

    // node::Start expects all arguments in one contiguous buffer.
    size_t total = 0;
    for (jsize i = 0; i < argc; i++) {
        auto s = static_cast<jstring>(env->GetObjectArrayElement(arguments, i));
        const char *c = env->GetStringUTFChars(s, nullptr);
        total += strlen(c) + 1;
        env->ReleaseStringUTFChars(s, c);
        env->DeleteLocalRef(s);
    }
    char *block = static_cast<char *>(calloc(total, sizeof(char)));
    char **argv = static_cast<char **>(calloc(argc + 1, sizeof(char *)));
    char *cursor = block;
    for (jsize i = 0; i < argc; i++) {
        auto s = static_cast<jstring>(env->GetObjectArrayElement(arguments, i));
        const char *c = env->GetStringUTFChars(s, nullptr);
        size_t len = strlen(c);
        memcpy(cursor, c, len);
        argv[i] = cursor;
        cursor += len + 1;
        env->ReleaseStringUTFChars(s, c);
        env->DeleteLocalRef(s);
    }
    argv[argc] = nullptr;

    redirect_output();
    int code = node::Start(argc, argv);  // blocks until the engine's event loop ends
    free(argv);
    free(block);
    return code;
}

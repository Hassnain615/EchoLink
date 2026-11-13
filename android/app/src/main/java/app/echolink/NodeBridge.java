package app.echolink;

/** Thin wrapper around the embedded Node.js runtime (libnode.so from nodejs-mobile). */
final class NodeBridge {
    static {
        System.loadLibrary("native-lib");
        System.loadLibrary("node");
    }

    private NodeBridge() {}

    /** Runs Node with the given argv. Blocks until the engine stops. Callable once per process. */
    static native int startNodeWithArguments(String[] arguments);
}

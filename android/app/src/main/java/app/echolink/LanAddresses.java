package app.echolink;

import java.io.File;
import java.io.FileOutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Lists this phone's Wi-Fi / hotspot IPv4 addresses. Node's own interface lookup is blocked on
 * Android 11+, so the app writes them to a file the engine reads to build the QR join link.
 */
final class LanAddresses {
    private LanAddresses() {}

    static List<String> list() {
        List<String> hotspot = new ArrayList<>();
        List<String> wifi = new ArrayList<>();
        List<String> other = new ArrayList<>();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                String name = ni.getName().toLowerCase();
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (!(a instanceof Inet4Address) || a.isLoopbackAddress() || a.isLinkLocalAddress()) continue;
                    if (!a.isSiteLocalAddress()) continue; // skip mobile-data public addresses
                    String ip = a.getHostAddress();
                    if (name.startsWith("ap") || name.startsWith("swlan") || name.startsWith("softap") || name.startsWith("wlan1")) hotspot.add(ip);
                    else if (name.startsWith("wlan")) wifi.add(ip);
                    else if (!name.startsWith("rmnet") && !name.startsWith("ccmni") && !name.startsWith("tun")) other.add(ip);
                }
            }
        } catch (Exception ignored) {
            // No interfaces readable; the engine falls back to its own detection.
        }
        List<String> all = new ArrayList<>(hotspot);
        all.addAll(wifi);
        all.addAll(other);
        return all;
    }

    /** Atomically replaces the address file with one IPv4 per line. */
    static boolean write(File file, String text) {
        File tmp = new File(file.getPath() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            return false;
        }
        return tmp.renameTo(file);
    }
}

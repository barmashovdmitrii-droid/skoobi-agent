package org.skoobi.app;

import android.content.Context;
import android.system.Os;
import java.io.*;
import java.net.*;
import java.security.MessageDigest;

final class VoiceAssets {
    static final int MODEL_BYTES = 224893347;
    static final String MODEL = "gigaam.onnx";
    static final String BASE = "https://huggingface.co/istupakov/gigaam-v3-onnx/resolve/322c3b29492673eb7d0b434bfa9dfb8653e34d02/";
    interface Download { void progress(long received) throws InterruptedIOException; }

    static File directory(Context context) { return new File(context.getNoBackupFilesDir(), "gigaam-v3"); }

    static boolean ready(Context context) {
        return new File(directory(context), MODEL).length() == MODEL_BYTES;
    }

    private static void install(File file, InputStream input, String sha, long limit, Download progress) throws Exception {
        File staging = File.createTempFile("download-", ".part", file.getParentFile());
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long total = 0;
            byte[] buf = new byte[64 * 1024];
            try (FileOutputStream output = new FileOutputStream(staging)) {
                int n;
                while ((n = input.read(buf)) != -1) {
                    total += n;
                    if (total > limit) throw new IOException("Unexpected asset size");
                    if (progress != null) progress.progress(total);
                    digest.update(buf, 0, n);
                    output.write(buf, 0, n);
                }
                output.getFD().sync();
            }
            StringBuilder hex = new StringBuilder();
            for (byte b : digest.digest()) hex.append(String.format(java.util.Locale.ROOT, "%02x", b & 255));
            if (!sha.contentEquals(hex)) throw new IOException("Asset checksum mismatch");
            if (progress != null) progress.progress(total);
            Os.rename(staging.getPath(), file.getPath());
        } finally {
            staging.delete();
        }
    }

    static synchronized void prepare(Context context, Download progress) throws Exception {
        File dir = directory(context);
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("Cannot create model directory");
        // A process killed during download can leave only an uncommitted temporary file.
        File[] abandoned = dir.listFiles((d, name) -> name.startsWith("download-") && name.endsWith(".part"));
        if (abandoned != null) for (File item : abandoned) item.delete();
        String[][] components = {
            {"gigaam_v3.onnx", "919c3bc8a434b6e733e5fe5dcd247974d0a7b1f2bc5b6995b6ad55f7225e014d"},
            {"vocab.txt", "142de7570b3de5b3035ce111a89c228e80e6085273731d944093ddf24fa539cd"}
        };
        for (String[] entry : components) {
            File file = new File(dir, entry[0]);
            if (!file.isFile()) try (InputStream in = context.getAssets().open("voice/" + entry[0])) {
                install(file, in, entry[1], 1024 * 1024, null);
            }
        }
        if (ready(context)) return;
        if (dir.getUsableSpace() < MODEL_BYTES + 8L * 1024 * 1024) throw new IOException("Not enough space");
        HttpURLConnection connection = (HttpURLConnection) new URL(BASE + "v3_e2e_ctc.int8.onnx").openConnection();
        connection.setConnectTimeout(20000);
        connection.setReadTimeout(30000);
        try (InputStream in = connection.getInputStream()) {
            install(new File(dir, MODEL), in,
                    "2e3fcb7a7b66030336fd10c2fcfb033bd1dc7e1bf238fe5cfd83b1d0cfc9d28e", MODEL_BYTES, progress);
        } finally { connection.disconnect(); }
    }
}

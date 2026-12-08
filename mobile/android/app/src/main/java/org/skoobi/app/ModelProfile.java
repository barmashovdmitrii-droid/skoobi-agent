package org.skoobi.app;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import android.util.Base64;
import org.json.JSONObject;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** One atomic profile in the app's private no-backup directory. */
final class ModelProfile {
    private static final String ALIAS = "org.skoobi.app.model.v1";

    private static AtomicFile file(Context context) {
        return new AtomicFile(new File(context.getNoBackupFilesDir(), "model.json"));
    }

    static synchronized JSONObject read(Context context) throws Exception {
        AtomicFile target = file(context);
        try {
            return new JSONObject(new String(target.readFully(), StandardCharsets.UTF_8));
        } catch (FileNotFoundException missing) {
            if (target.getBaseFile().exists()) throw missing;
            return new JSONObject();
        }
    }

    private static SecretKey key(boolean create) throws Exception {
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        SecretKey key = (SecretKey) keys.getKey(ALIAS, null);
        if (key != null) return key;
        if (!create) throw new GeneralSecurityException();
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build());
        return generator.generateKey();
    }

    // Authenticate the provider and canonical origin validated by Rust.
    private static byte[] binding(String kind, String origin) {
        return (kind + "\n" + origin).getBytes(StandardCharsets.UTF_8);
    }

    static synchronized JSONObject save(Context context, String kind, JSONObject checked, String replacement, boolean clear) throws Exception {
        JSONObject old = read(context);
        String origin = checked.getString("origin");
        JSONObject next = new JSONObject().put("kind", kind).put("url", checked.getString("url"))
                .put("model", checked.getString("model")).put("origin", origin);
        if (!clear && !replacement.isEmpty()) {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key(true));
            cipher.updateAAD(binding(kind, origin));
            byte[] bytes = replacement.getBytes(StandardCharsets.UTF_8);
            try {
                next.put("secret", new JSONObject().put("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                        .put("data", Base64.encodeToString(cipher.doFinal(bytes), Base64.NO_WRAP)));
            } finally {
                Arrays.fill(bytes, (byte) 0);
            }
        } else if (!clear && kind.equals(old.optString("kind")) && origin.equals(old.optString("origin")) && old.has("secret")) {
            next.put("secret", old.getJSONObject("secret"));
        }
        AtomicFile target = file(context);
        FileOutputStream out = target.startWrite();
        try {
            out.write(next.toString().getBytes(StandardCharsets.UTF_8));
            target.finishWrite(out);
        } catch (Exception failure) {
            target.failWrite(out);
            throw failure;
        }
        return next;
    }

    static String secret(JSONObject profile, String kind, String origin) throws Exception {
        if (!profile.has("secret")) return "";
        JSONObject sealed = profile.getJSONObject("secret");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, Base64.decode(sealed.getString("iv"), Base64.NO_WRAP)));
        cipher.updateAAD(binding(kind, origin));
        byte[] clear = cipher.doFinal(Base64.decode(sealed.getString("data"), Base64.NO_WRAP));
        try {
            return new String(clear, StandardCharsets.UTF_8);
        } finally {
            Arrays.fill(clear, (byte) 0);
        }
    }
}

package org.gamesentenceminer.remote;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONObject;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.BufferedInputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;

final class HostConnection {
    static SharedPreferences settings(Context context) {
        return context.getSharedPreferences("host", Context.MODE_PRIVATE);
    }

    private static synchronized KeyStore.PrivateKeyEntry identity() throws Exception {
        String alias = "gsm-remote-device";
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (!store.containsAlias(alias)) {
            KeyPairGenerator keys = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore");
            keys.initialize(new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256).build());
            keys.generateKeyPair();
        }
        return (KeyStore.PrivateKeyEntry) store.getEntry(alias, null);
    }

    static JSONObject request(Context context, Socket socket, String action, String text) throws Exception {
        JSONObject fields = new JSONObject();
        if (text != null) fields.put("text", text);
        return readerRequest(context, socket, action, fields);
    }

    static JSONObject readerRequest(Context context, Socket socket, String action, JSONObject fields) throws Exception {
        SharedPreferences prefs = settings(context);
        socket.connect(new InetSocketAddress(prefs.getString("address", ""), prefs.getInt("port", 7279)), 7000);
        socket.setSoTimeout(30000);
        socket.setKeepAlive(true);
        socket.setTcpNoDelay(true);
        KeyStore.PrivateKeyEntry identity = identity();
        String publicKey = Base64.encodeToString(identity.getCertificate().getPublicKey().getEncoded(), Base64.NO_WRAP);
        JSONObject header = new JSONObject()
                .put("v", 2).put("action", action).put("publicKey", publicKey)
                .put("game", prefs.getString("game", "Android"));
        if (action.equals("stream")) {
            header.put("format", "flv").put("portrait", prefs.getBoolean("portrait", false));
        }
        if (action.equals("pair")) {
            String name = Build.MODEL.replaceAll("[^\\p{L}\\p{N} ._()-]", " ").trim();
            header.put("device", name.isEmpty() ? "Android" : name.substring(0, Math.min(name.length(), 80)));
        }
        for (String name : new String[]{"text", "lineId", "term", "reading", "offset", "index", "reader"}) {
            if (fields.has(name)) header.put(name, fields.get(name));
        }
        if (action.equals("historyUpload")) header.put("batch",fields.getJSONObject("batch"));
        if (action.equals("historyCreate")) header.put("library",fields.getString("library")).put("title",fields.getString("title"));
        String request = header.toString();
        socket.getOutputStream().write((request + "\n").getBytes(StandardCharsets.UTF_8));
        BufferedInputStream input = new BufferedInputStream(socket.getInputStream());
        String challenge = response(input).getString("challenge");
        if (!challenge.matches("[0-9a-fA-F-]{36}")) throw new IOException("Invalid challenge from GSM");
        Signature signature = Signature.getInstance("SHA256withECDSA");
        signature.initSign(identity.getPrivateKey());
        signature.update(("GSM Remote v2\n" + challenge + "\n" + request).getBytes(StandardCharsets.UTF_8));
        String proof = Base64.encodeToString(signature.sign(), Base64.NO_WRAP);
        socket.getOutputStream().write((proof + "\n").getBytes(StandardCharsets.US_ASCII));
        if (action.equals("pair")) socket.setSoTimeout(95000);
        if (action.equals("mine")) socket.setSoTimeout(90000);
        return response(input);
    }

    private static JSONObject response(BufferedInputStream input) throws Exception {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        while (line.size() < 2 * 1024 * 1024) {
            int b = input.read();
            if (b < 0) throw new IOException("GSM closed the connection");
            if (b == '\n') {
                JSONObject response = new JSONObject(line.toString("UTF-8"));
                if (!response.getBoolean("ok")) throw new IOException(response.optString("error"));
                return response.getJSONObject("data");
            }
            line.write(b);
        }
        throw new IOException("Response from GSM was too large");
    }

    static String message(Exception e) {
        return e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
    }
}

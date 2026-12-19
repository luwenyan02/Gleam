package com.gleam.shiguang;

import java.io.IOException;
import java.io.InputStream;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.ScheduledFuture;
import okhttp3.Call;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/** Raw-byte response ownership. The state lock never covers a blocking read. */
final class GleamAiStreamSession {
    static final int CHUNK_BYTES = 8192;
    static final int MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
    // Preserve the existing nine-photo (15M data-URL characters each) input boundary.
    static final int MAX_REQUEST_CHARS = 140_000_000;
    static final int MAX_REQUEST_BYTES = 144 * 1024 * 1024;
    static final long TIMEOUT_MS = 120_000;
    private final Call call;
    private Response response;
    private InputStream input;
    private int received;
    private boolean reading, closed;
    private String reason;
    private ScheduledFuture<?> deadline;

    GleamAiStreamSession(Call call) { this.call = call; }

    static OkHttpClient client() {
        return new OkHttpClient.Builder().connectTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS).readTimeout(TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .callTimeout(TIMEOUT_MS, TimeUnit.MILLISECONDS).followRedirects(false)
            .followSslRedirects(false).retryOnConnectionFailure(false).build();
    }

    static Request request(String url, String authorization, String body) {
        return request(url, authorization, body, false);
    }

    static Request mcpRequest(String url, String body, java.util.Map<String,String> headers) {
        if (url == null || body == null || url.length() > 2048 || body.length() > 65536 || headers.size() > 40) {
            throw new IllegalArgumentException();
        }
        URI uri = URI.create(url);
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getRawUserInfo() != null
            || uri.getFragment() != null || uri.getRawQuery() != null) throw new IllegalArgumentException();
        Request.Builder request = new Request.Builder().url(url).header("Accept", "application/json, text/event-stream");
        for (java.util.Map.Entry<String,String> entry : headers.entrySet()) {
            if (!entry.getKey().matches("authorization|x-api-key|api-key|mcp-protocol-version|mcp-session-id|mcp-method|mcp-name|mcp-param-[a-z0-9_.-]{1,80}")
                || entry.getValue().length() > 8192) throw new IllegalArgumentException();
            request.header(entry.getKey(), entry.getValue());
        }
        return request.post(RequestBody.create(body.getBytes(StandardCharsets.UTF_8),
            MediaType.get("application/json; charset=utf-8"))).build();
    }

    static Request request(String url, String authorization, String body, boolean jsonResponse) {
        if (url == null || authorization == null || body == null || body.length() > MAX_REQUEST_CHARS) throw new IllegalArgumentException();
        URI uri = URI.create(url);
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getRawUserInfo() != null || uri.getFragment() != null
            || !authorization.startsWith("Bearer ") || authorization.length() > 8192 || authorization.indexOf('\n') >= 0 || authorization.indexOf('\r') >= 0) {
            throw new IllegalArgumentException();
        }
        long byteLength = 0;
        for (int index = 0; index < body.length(); index++) {
            char value = body.charAt(index);
            if (value < 128) byteLength++;
            else if (value < 2048) byteLength += 2;
            else if (Character.isHighSurrogate(value) && index + 1 < body.length() && Character.isLowSurrogate(body.charAt(index + 1))) { byteLength += 4; index++; }
            else byteLength += 3;
            if (byteLength > MAX_REQUEST_BYTES) throw new IllegalArgumentException();
        }
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        return new Request.Builder().url(url).header("Authorization", authorization).header("Accept", jsonResponse ? "application/json" : "text/event-stream")
            .post(RequestBody.create(bytes, MediaType.get("application/json; charset=utf-8"))).build();
    }

    synchronized boolean attach(Response next) {
        if (closed) { try { next.close(); } catch (RuntimeException ignored) {} return false; }
        response = next;
        input = next.body() == null ? new ByteArrayInputStream(new byte[0]) : next.body().byteStream();
        return true;
    }

    byte[] read() throws IOException {
        final InputStream source;
        synchronized (this) {
            if (closed || input == null || reading) throw new IOException("STREAM_STATE");
            reading = true; source = input;
        }
        try {
            byte[] buffer = new byte[CHUNK_BYTES];
            int count;
            do { count = source.read(buffer); } while (count == 0);
            synchronized (this) {
                if (closed) throw new IOException("STREAM_CLOSED");
                if (count > 0 && (received += count) > MAX_RESPONSE_BYTES) throw new IOException("STREAM_TOO_LARGE");
            }
            if (count < 0) { close("EOF"); return null; }
            return Arrays.copyOf(buffer, count);
        } catch (IOException failure) {
            close("NETWORK"); throw failure;
        } finally { synchronized (this) { reading = false; } }
    }

    void close(String code) {
        final Response owned;
        final ScheduledFuture<?> timeout;
        synchronized (this) {
            if (closed) return;
            closed = true; reason = code; owned = response; response = null; input = null; timeout = deadline; deadline = null;
        }
        if (timeout != null) timeout.cancel(false);
        if (!"EOF".equals(code)) call.cancel();
        if (owned != null) { try { owned.close(); } catch (RuntimeException ignored) {} }
    }
    static final int MAX_TOOL_ERROR_BYTES = 8192;
    private static final java.util.regex.Pattern TOOL_PARAM_RE =
        java.util.regex.Pattern.compile("^(tools|tool_choice|parallel_tool_calls|function_call|functions)$", java.util.regex.Pattern.CASE_INSENSITIVE);
    private static final java.util.regex.Pattern TOOL_CODE_RE =
        java.util.regex.Pattern.compile("^(unsupported|unrecognized|unknown|not_supported)(_\\w+)?$", java.util.regex.Pattern.CASE_INSENSITIVE);
    private static final java.util.regex.Pattern TOOL_SUBFIELD_RE =
        java.util.regex.Pattern.compile("\\btools(?:\\[|\\.\\w)", java.util.regex.Pattern.CASE_INSENSITIVE);
    private static final java.util.regex.Pattern TOOL_NAME_RE =
        java.util.regex.Pattern.compile("\\b(tools|tool_choice|parallel_tool_calls|function[ _]calling)\\b", java.util.regex.Pattern.CASE_INSENSITIVE);
    private static final java.util.regex.Pattern TOOL_UNSUPPORTED_RE =
        java.util.regex.Pattern.compile("not (?:currently )?support|unsupported|unknown (?:field|parameter)|unrecognized (?:field|parameter)|不支持", java.util.regex.Pattern.CASE_INSENSITIVE);

    /** Bounded local classification only; raw error text never leaves native memory. */
    static boolean rejectsTools(int status, InputStream body) {
        if ((status != 400 && status != 422 && status != 501) || body == null) return false;
        String text;
        try {
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[1024];
            int total = 0, read;
            while (total < MAX_TOOL_ERROR_BYTES && (read = body.read(buf, 0, Math.min(buf.length, MAX_TOOL_ERROR_BYTES - total))) != -1) {
                if (read > 0) { out.write(buf, 0, read); total += read; }
            }
            text = new String(out.toByteArray(), StandardCharsets.UTF_8);
        } catch (IOException ignored) { return false; }
        if (text.isEmpty()) return false;
        String param = null, code = null, message = null;
        String trimmed = text.trim();
        if (trimmed.startsWith("{")) {
            try {
                org.json.JSONObject root = new org.json.JSONObject(trimmed);
                org.json.JSONObject err = root.optJSONObject("error");
                org.json.JSONObject target = err != null ? err : root;
                Object p = target.opt("param");
                Object c = target.opt("code");
                Object m = target.opt("message");
                if (p instanceof String) param = (String) p;
                if (c instanceof String) code = (String) c;
                if (m instanceof String) message = (String) m;
            } catch (Exception ignored) { return false; }
        } else if (trimmed.startsWith("<") || trimmed.startsWith("[")) {
            return false;
        } else {
            message = text;
        }
        if (param != null && !param.isEmpty() && !TOOL_PARAM_RE.matcher(param).matches()) return false;
        if (param != null && TOOL_PARAM_RE.matcher(param).matches() && code != null && TOOL_CODE_RE.matcher(code).matches()) return true;
        return message != null && !TOOL_SUBFIELD_RE.matcher(message).find()
            && TOOL_NAME_RE.matcher(message).find()
            && TOOL_UNSUPPORTED_RE.matcher(message).find();
    }

    synchronized void deadline(ScheduledFuture<?> timeout) { if (closed) timeout.cancel(false); else deadline = timeout; }
    synchronized boolean closed() { return closed; }
    synchronized String reason() { return reason; }
}

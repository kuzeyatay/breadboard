package com.reactnativecommunity.webview;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.view.View;
import android.webkit.PermissionRequest;
import android.webkit.WebView;
import androidx.annotation.Keep;
import com.facebook.react.modules.core.PermissionAwareActivity;
import java.util.ArrayList;
import java.util.List;

/** Android's app-level camera grant also covers pairing. A website must get
 * its own consent for the specific inputs even after Android has granted it. */
@Keep
public class BreadboardWebChromeClient extends RNCWebChromeClient {
    private static final int WEB_INPUTS = 0x42b;
    private PermissionRequest pending;
    private AlertDialog prompt;
    private String document;

    public BreadboardWebChromeClient(RNCWebView view) { super(view); }

    private boolean browser() {
        if (!(mWebView.getParent() instanceof View) || mWebView.getWebChromeClient() != this ||
            !mWebView.isAttachedToWindow() || !mWebView.isShown()) return false;
        View wrapper = (View) mWebView.getParent();
        return "breadboard-browser".equals(wrapper.getTag(com.facebook.react.R.id.view_tag_native_id));
    }

    private static String host(Uri uri) {
        if (uri == null || !"https".equals(uri.getScheme()) || uri.getUserInfo() != null ||
            (uri.getPort() != -1 && uri.getPort() != 443)) return null;
        String value = uri.getHost();
        if (value == null || value.length() > 253 || !value.matches("[A-Za-z0-9.-]+\\.[A-Za-z]{2,63}")) return null;
        return value;
    }

    @Override public void onPermissionRequest(PermissionRequest request) {
        Activity activity = mWebView.getThemedReactContext().getCurrentActivity();
        String url = mWebView.getUrl();
        String page = url == null ? null : host(Uri.parse(url));
        String site = host(request.getOrigin());
        if (pending != null || !(activity instanceof PermissionAwareActivity) || activity.isFinishing() ||
            activity.isDestroyed() || !browser() || !mWebView.hasWindowFocus() || page == null || site == null) {
            request.deny();
            return;
        }
        boolean mic = false, camera = false;
        for (String resource : request.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) mic = true;
            else if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) camera = true;
            else { request.deny(); return; }
        }
        if (!mic && !camera) { request.deny(); return; }
        List<String> resources = new ArrayList<>();
        List<String> missing = new ArrayList<>();
        if (mic) {
            resources.add(PermissionRequest.RESOURCE_AUDIO_CAPTURE);
            if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
                missing.add(Manifest.permission.RECORD_AUDIO);
        }
        if (camera) {
            resources.add(PermissionRequest.RESOURCE_VIDEO_CAPTURE);
            if (activity.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED)
                missing.add(Manifest.permission.CAMERA);
        }
        String inputs = mic && camera ? "microphone and camera" : mic ? "microphone" : "camera";
        String from = site.equalsIgnoreCase(page) ? site : site + " on " + page;
        pending = request;
        document = url;
        try {
            prompt = new AlertDialog.Builder(activity)
                .setMessage("Allow " + from + " to use your " + inputs + "?")
                .setNegativeButton("Block", (d, button) -> finish(request, null))
                .setOnCancelListener(d -> finish(request, null))
                .setPositiveButton("Allow", (d, button) -> {
                    if (pending != request) return;
                    if (!current(activity)) { finish(request, null); return; }
                    if (missing.isEmpty()) { finish(request, resources); return; }
                    try {
                        ((PermissionAwareActivity) activity).requestPermissions(missing.toArray(new String[0]), WEB_INPUTS,
                            (code, names, results) -> {
                                if (code != WEB_INPUTS) return false;
                                if (pending != request) return true;
                                boolean allowed = current(activity) && results.length == missing.size();
                                for (String permission : missing)
                                    allowed &= activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
                                finish(request, allowed ? resources : null);
                                return true;
                            });
                    } catch (RuntimeException unavailable) { finish(request, null); }
                }).show();
            prompt.getButton(AlertDialog.BUTTON_POSITIVE).setFilterTouchesWhenObscured(true);
        } catch (RuntimeException closed) { finish(request, null); }
    }

    private boolean current(Activity activity) {
        return browser() && document != null && document.equals(mWebView.getUrl()) &&
            mWebView.getThemedReactContext().getCurrentActivity() == activity && !activity.isFinishing() && !activity.isDestroyed();
    }

    private void finish(PermissionRequest request, List<String> allowed) {
        if (request == null || request != pending) return;
        clear();
        if (allowed == null) request.deny();
        else request.grant(allowed.toArray(new String[0]));
    }

    private void clear() {
        pending = null;
        document = null;
        if (prompt != null && prompt.isShowing()) prompt.dismiss();
        prompt = null;
    }

    @Override public void onPermissionRequestCanceled(PermissionRequest request) {
        if (pending == request) clear();
    }

    @Override public void onProgressChanged(WebView view, int progress) {
        if (pending != null && !document.equals(view.getUrl())) finish(pending, null);
        super.onProgressChanged(view, progress);
    }

    @Override public void onHostDestroy() {
        finish(pending, null);
        super.onHostDestroy();
    }
}

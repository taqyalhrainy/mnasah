package com.mansah.platform;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;
import org.json.JSONObject;
import java.util.Collections;

public class MainActivity extends Activity {
    private static final String ORIGIN = "https://emtidad-alelm.onrender.com";
    private static final String START_URL = ORIGIN + "/students";
    private static final int MEDIA_PERMISSION_REQUEST = 1001;
    private static final int NOTIFICATION_PERMISSION_REQUEST = 1002;

    private WebView webView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (!hasMediaPermissions()) requestPermissions(new String[] { Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO }, MEDIA_PERMISSION_REQUEST);

        webView = new WebView(this);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setDatabaseEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setUserAgentString(settings.getUserAgentString() + " ImtidadAndroid/1.1");

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(webView, "ImtidadNativeCalls", Collections.singleton(ORIGIN),
                (view, message, origin, isMainFrame, reply) -> {
                    if (isMainFrame && "token".equals(message.getData()) && !FirebaseApp.getApps(this).isEmpty()) {
                        requestCallToken();
                    }
                });
        }
        webView.setWebViewClient(new WebViewClient());
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                runOnUiThread(() -> {
                    Uri origin = request.getOrigin();
                    if (!"https".equals(origin.getScheme()) || !"emtidad-alelm.onrender.com".equals(origin.getHost())
                        || (origin.getPort() != -1 && origin.getPort() != 443)) {
                        request.deny();
                    } else if (hasMediaPermissions()) {
                        request.grant(request.getResources());
                    } else {
                        request.deny();
                        requestPermissions(
                            new String[] { Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO },
                            MEDIA_PERMISSION_REQUEST
                        );
                    }
                });
            }
        });

        if (!openLesson(getIntent())) webView.loadUrl(START_URL);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        openLesson(intent);
    }

    private boolean openLesson(Intent intent) {
        String bookingId = intent.getStringExtra("bookingId");
        String portal = intent.getStringExtra("portal");
        if (bookingId == null || !bookingId.matches("[A-Za-z0-9_-]{1,120}")
            || !("students".equals(portal) || "teachers".equals(portal))) return false;
        getSystemService(NotificationManager.class).cancel(IncomingLessonService.NOTIFICATION_ID);
        String url = Uri.parse(ORIGIN).buildUpon().appendPath(portal)
            .appendQueryParameter("view", "rooms").appendQueryParameter("lesson", bookingId)
            .appendQueryParameter("join", "1").build().toString();
        webView.loadUrl(url);
        return true;
    }

    private void requestCallToken() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            sendCallToken("");
            if (!getPreferences(MODE_PRIVATE).getBoolean("askedCallNotifications", false)) {
                getPreferences(MODE_PRIVATE).edit().putBoolean("askedCallNotifications", true).apply();
                requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, NOTIFICATION_PERMISSION_REQUEST);
            }
            return;
        }
        if (!IncomingLessonService.notificationsEnabled(this)) {
            sendCallToken("");
            return;
        }
        FirebaseMessaging.getInstance().getToken().addOnSuccessListener(this, this::sendCallToken);
    }

    private void sendCallToken(String token) {
        String originCheck = "if (location.origin === " + JSONObject.quote(ORIGIN) + ") ";
        String event = "window.dispatchEvent(new CustomEvent('imtidad-native-call-token',"
            + "{detail:{platform:'android',environment:'production',token:" + JSONObject.quote(token) + "}}));";
        webView.evaluateJavascript(originCheck + event, null);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == NOTIFICATION_PERMISSION_REQUEST && results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            requestCallToken();
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    private boolean hasMediaPermissions() {
        return checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
            && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }
}

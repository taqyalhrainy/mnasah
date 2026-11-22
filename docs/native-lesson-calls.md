# Native incoming lesson calls

Incoming lesson calls use the same server-side window as the in-browser ringtone. Web Push messages continue through the existing subscription and service worker. The native application registers its own call token using the signed-in learning portal session.

## Android

Register the Android app ID `com.mansah.platform` in the platform's Firebase project. Install its `google-services.json` in `android/app/` for the build. Use the existing Android signing identity for any APK intended to upgrade an earlier install. The server uses `FCM_SERVICE_ACCOUNT_B64`, the base64-encoded service-account JSON for the FCM HTTP v1 API. Put it in the main Render service's secret environment.

Use an Android device with Google Play services, install the new build, sign in and allow notifications. Registering the app from Chrome's installation prompt still installs the web app. The Android build can be compiled separately for development using `gradle -p android :app:assembleDebug`.

## iOS

Open `ios/Emtidad.xcodeproj` in Xcode. Set the Apple Developer signing team and register the bundle ID with Push Notifications enabled. Set `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_KEY_B64` (base64-encoded APNs .p8), and `APNS_BUNDLE_ID` on the main Render service. Debug device builds use the development APNs endpoint. TestFlight builds use production APNs.

## Release check

With the receiving account signed in on a real device, move to another app and then repeat with the screen locked. Enter a confirmed lesson from the other account. Check that the phone rings, accepting opens the same lesson, and ignoring lets the caller stay afterward. Repeat in both directions and confirm no second ring while both participants are present. Validate Google sign-in separately in any native build before distribution.

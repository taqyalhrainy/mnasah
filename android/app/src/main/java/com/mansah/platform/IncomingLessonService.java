package com.mansah.platform;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Person;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;

public final class IncomingLessonService extends FirebaseMessagingService {
    static final int NOTIFICATION_ID = 1401;
    private static final String CHANNEL_ID = "incoming_lessons";

    static boolean notificationsEnabled(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        NotificationChannel channel = manager.getNotificationChannel(CHANNEL_ID);
        return manager.areNotificationsEnabled() && (channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE);
    }

    @Override
    public void onMessageReceived(RemoteMessage message) {
        Map<String, String> call = message.getData();
        if (!"incoming-lesson".equals(call.get("kind")) || !notificationsEnabled(this)) return;
        String bookingId = call.get("bookingId");
        String portal = call.get("portal");
        if (bookingId == null || !bookingId.matches("[A-Za-z0-9_-]{1,120}")
            || !("students".equals(portal) || "teachers".equals(portal))) return;
        long remaining;
        try {
            remaining = Long.parseLong(call.get("expiresAt")) - System.currentTimeMillis();
        } catch (NumberFormatException ignored) {
            return;
        }
        if (remaining <= 0) return;

        NotificationManager manager = getSystemService(NotificationManager.class);
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "مكالمات الحصص", NotificationManager.IMPORTANCE_HIGH);
        channel.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE), new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
        channel.enableVibration(true);
        manager.createNotificationChannel(channel);

        Intent open = new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra("bookingId", bookingId).putExtra("portal", portal);
        PendingIntent answer = PendingIntent.getActivity(this, 1, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent dismiss = PendingIntent.getBroadcast(this, 2, new Intent(this, DismissIncomingLesson.class), PendingIntent.FLAG_IMMUTABLE);
        String caller = call.get("caller");
        if (caller == null || caller.trim().isEmpty()) caller = "امتداد العلم";
        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_menu_call)
            .setContentTitle(caller)
            .setContentText("مكالمة حصة واردة")
            .setCategory(Notification.CATEGORY_CALL)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(answer)
            .setDeleteIntent(dismiss)
            .setTimeoutAfter(Math.min(15000, remaining))
            .setAutoCancel(true);
        if (Build.VERSION.SDK_INT >= 31) {
            builder.setStyle(Notification.CallStyle.forIncomingCall(new Person.Builder().setName(caller).setImportant(true).build(), dismiss, answer));
        } else {
            builder.addAction(new Notification.Action.Builder(null, "تجاهل", dismiss).build());
            builder.addAction(new Notification.Action.Builder(null, "انضم للحصة", answer).build());
        }
        Notification notification = builder.build();
        notification.flags |= Notification.FLAG_INSISTENT;
        manager.notify(NOTIFICATION_ID, notification);
    }
}

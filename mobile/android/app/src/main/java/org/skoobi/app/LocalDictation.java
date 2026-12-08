package org.skoobi.app;

import android.Manifest;
import android.app.AlertDialog;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import java.io.File;
import java.io.InterruptedIOException;
import java.util.Arrays;
import org.json.JSONObject;

/** Captures only while the recording dialog is open. PCM lives in memory. */
final class LocalDictation {
    private static final int PERMISSION = 42, RATE = 16000, LIMIT = RATE * 120;
    private final SkoobiActivity activity;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private AlertDialog dialog;
    private volatile int generation;
    private volatile boolean finish;
    private boolean awaitingPermission;

    LocalDictation(SkoobiActivity activity) { this.activity = activity; }

    void start() {
        // The bundled ONNX Runtime supports Android 7 and later.
        if (Build.VERSION.SDK_INT < 24) { activity.systemDictation(); return; }
        if (VoiceAssets.ready(activity)) { prepare(false); return; }
        dialog = new AlertDialog.Builder(activity)
                .setTitle("Распознавание русской речи")
                .setMessage("Скачать GigaAM один раз (215 МиБ)? После загрузки Скуби распознаёт речь на телефоне без интернета.")
                .setPositiveButton("Скачать", (d,w) -> prepare(true))
                .setNeutralButton("Системный ввод", (d,w) -> activity.systemDictation())
                .setNegativeButton("Отмена", null).show();
    }

    private void prepare(boolean download) {
        int id = ++generation;
        Context app = activity.getApplicationContext();
        if (download) {
            dialog = new AlertDialog.Builder(activity).setTitle("Загрузка GigaAM")
                    .setMessage("Подключаюсь…").setNegativeButton("Отмена", (d,w) -> cancel())
                    .setOnCancelListener(d -> cancel()).show();
        }
        new Thread(() -> {
            final int[] last = {-1};
            try {
                VoiceAssets.prepare(app, received -> {
                    if (generation != id) throw new InterruptedIOException();
                    int percent = (int)(received * 100 / VoiceAssets.MODEL_BYTES);
                    if (percent == last[0]) return;
                    last[0] = percent;
                    ui.post(() -> { if (generation == id && dialog != null) dialog.setMessage(percent + " %"); });
                });
                ui.post(() -> {
                    if (generation != id) return;
                    dismiss();
                    if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) record();
                    else {
                        awaitingPermission = true;
                        activity.requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, PERMISSION);
                    }
                });
            } catch (Exception e) {
                fail(id, "Не удалось подготовить GigaAM. Проверьте подключение и свободное место, затем повторите.");
            }
        }, "skoobi-voice-model").start();
    }

    void permission(int requestCode, int[] grants) {
        if (requestCode != PERMISSION || !awaitingPermission) return;
        awaitingPermission = false;
        if (grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED) record();
        else dialog = new AlertDialog.Builder(activity).setTitle("Доступ к микрофону")
                .setMessage("Для GigaAM разрешите запись звука в настройках приложения.")
                .setPositiveButton("Системный ввод", (d,w) -> activity.systemDictation())
                .setNegativeButton("Закрыть", null).show();
    }

    private void record() {
        int id = ++generation;
        finish = false;
        dialog = new AlertDialog.Builder(activity).setTitle("Диктовка")
                .setMessage("Говорите по-русски. Когда закончите, нажмите «Готово».")
                .setPositiveButton("Готово", (d,w) -> { finish = true; processing(id); })
                .setNeutralButton("Другой язык", (d,w) -> { cancel(); activity.systemDictation(); })
                .setNegativeButton("Отмена", (d,w) -> cancel())
                .setOnCancelListener(d -> cancel()).show();
        final File model = VoiceAssets.directory(activity);
        final String library = activity.getApplicationInfo().sourceDir + "!/lib/arm64-v8a/libonnxruntime.so";
        new Thread(() -> capture(id, model, library), "skoobi-dictation").start();
    }

    private void processing(int id) {
        if (generation != id) return;
        dismiss();
        dialog = new AlertDialog.Builder(activity).setMessage("Распознаю…")
                .setNegativeButton("Отмена", (d,w) -> cancel()).setOnCancelListener(d -> cancel()).show();
    }

    private void capture(int id, File model, String library) {
        AudioRecord recorder = null;
        try {
            int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (min <= 0) throw new IllegalStateException();
            recorder = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, 8192));
            recorder.startRecording();
            if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IllegalStateException();
            short[] samples = new short[RATE * 4];
            int used = 0;
            while (generation == id && !finish && used < LIMIT) {
                if (used == samples.length) samples = Arrays.copyOf(samples, Math.min(LIMIT, used * 2));
                int n = recorder.read(samples, used, Math.min(1024, samples.length - used));
                if (n < 0) throw new IllegalStateException();
                if (n == 0) { SystemClock.sleep(10); continue; }
                used += n;
            }
            recorder.stop();
            recorder.release();
            recorder = null;
            if (generation != id) return;
            if (!finish) ui.post(() -> processing(id));
            JSONObject req = new JSONObject().put("op", "dictate").put("directory", model.getPath()).put("runtime", library);
            String text = SkoobiActivity.call(req, Arrays.copyOf(samples, used)).getString("text");
            ui.post(() -> {
                if (generation != id) return;
                dismiss();
                if (text.trim().isEmpty()) activity.voiceNotice("Речь не распознана. Попробуйте снова.");
                else activity.voiceDraft(text.trim());
            });
        } catch (SkoobiActivity.UserError e) {
            fail(id, e.getMessage());
        } catch (Exception | LinkageError e) {
            fail(id, "Не удалось записать или распознать речь. Проверьте микрофон и повторите.");
        } finally {
            if (recorder != null) recorder.release();
        }
    }

    private void fail(int id, String message) {
        ui.post(() -> {
            if (generation != id) return;
            dismiss(); activity.voiceNotice(message);
        });
    }
    private void dismiss() {
        if (dialog != null) { dialog.setOnCancelListener(null); dialog.dismiss(); dialog = null; }
    }
    void cancel() { ++generation; dismiss(); }
}

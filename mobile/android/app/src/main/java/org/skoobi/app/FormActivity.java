package org.skoobi.app;

import android.app.Activity;
import android.os.Build;
import android.text.InputType;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.widget.*;
import java.util.ArrayList;

/** Framework controls shared by the model and on-device notebook screens. */
abstract class FormActivity extends Activity {
    LinearLayout body;
    final ArrayList<View> controls = new ArrayList<>();

    final int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }

    final TextView label(String text, int size) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setPadding(0, dp(8), 0, dp(3));
        body.addView(view);
        return view;
    }

    final EditText field(String name, int inputType) {
        TextView caption = label(name, 16);
        EditText edit = new EditText(this);
        edit.setId(View.generateViewId());
        edit.setSaveEnabled(false);
        edit.setSingleLine((inputType & InputType.TYPE_TEXT_FLAG_MULTI_LINE) == 0);
        edit.setInputType(inputType);
        caption.setLabelFor(edit.getId());
        body.addView(edit);
        controls.add(edit);
        return edit;
    }

    final void button(String title, Runnable action) {
        Button button = new Button(this);
        button.setText(title);
        button.setAllCaps(false);
        button.setOnClickListener(v -> action.run());
        body.addView(button);
        controls.add(button);
    }

    final void page() {
        controls.clear();
        ScrollView scroll = new ScrollView(this);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            scroll.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets padding = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(padding.left, padding.top, padding.right, padding.bottom);
                return insets;
            });
        } else {
            scroll.setFitsSystemWindows(true);
        }
        body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setFocusableInTouchMode(true);
        body.setPadding(dp(20), dp(8), dp(20), dp(20));
        scroll.addView(body, new ScrollView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        setContentView(scroll);
    }
}

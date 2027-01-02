package com.royalarm.mailbebest;

import android.content.Context;
import java.util.Locale;

final class AppLanguage {
    private static boolean loaded;
    static final String[] CODES = {"hy", "ru", "en"};
    static final String[] NAMES = {"Հայերեն", "Русский", "English"};

    static void init(Context context) {
        if (loaded) return;
        Ui.load(context.getResources().openRawResource(R.raw.native_ui));
        Ui.select(context.getSharedPreferences("native_ui", Context.MODE_PRIVATE)
            .getString("language", Locale.getDefault().getLanguage()));
        loaded = true;
    }

    static void select(Context context, int index) {
        Ui.select(CODES[index]);
        context.getSharedPreferences("native_ui", Context.MODE_PRIVATE)
            .edit().putString("language", Ui.language()).apply();
    }
}

package com.royalarm.mailbebest;

import org.json.JSONArray;
import org.json.JSONObject;

// A first successful check establishes the baseline, including an empty inbox.
final class AlertState {
    final long latest;
    final boolean notify;

    AlertState(long previous, JSONArray rows, boolean pm) {
        long newest = 0;
        boolean unread = false;
        for (int i = 0; i < rows.length(); ++i) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null) continue;
            long id = row.optLong(pm ? "id" : "uid", 0);
            newest = Math.max(newest, id);
            if (id > previous && id > 0 && (pm ? row.isNull("readAt") : !row.optBoolean("seen")))
                unread = true;
        }
        latest = Math.max(previous, newest);
        notify = previous >= 0 && unread;
    }
}

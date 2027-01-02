#include <gtk/gtk.h>
#include <webkit2/webkit2.h>
#include <string.h>
#include <stdlib.h>

#ifndef APP_VERSION
#define APP_VERSION "2.8"
#endif

static const char *APP_PM_URL = "https://bebest.am/";
static const char *APP_MAIL_URL = "https://bebest.am/mail";

typedef struct {
  GtkWidget *window;
  WebKitWebView *web;
  GtkToggleButton *btn_pm;
  GtkToggleButton *btn_mail;
  gboolean syncing_tabs;
} BebestApp;

static gboolean is_allowed_uri(const char *uri) {
  if (!uri) return FALSE;
  if (g_str_has_prefix(uri, "https://bebest.am/") || strcmp(uri, "https://bebest.am") == 0) return TRUE;
  if (g_str_has_prefix(uri, "https://www.bebest.am/") || strcmp(uri, "https://www.bebest.am") == 0) return TRUE;
  return FALSE;
}

static void sync_switcher(BebestApp *app, gboolean is_mail) {
  app->syncing_tabs = TRUE;
  gtk_toggle_button_set_active(app->btn_pm, !is_mail);
  gtk_toggle_button_set_active(app->btn_mail, is_mail);
  gtk_window_set_title(GTK_WINDOW(app->window), is_mail ? "Mail Bebest" : "Bebest PM");
  app->syncing_tabs = FALSE;
}

static void on_pm_toggled(GtkToggleButton *btn, gpointer user_data) {
  BebestApp *app = (BebestApp *)user_data;
  if (app->syncing_tabs || !gtk_toggle_button_get_active(btn)) return;
  sync_switcher(app, FALSE);
  webkit_web_view_load_uri(app->web, APP_PM_URL);
}

static void on_mail_toggled(GtkToggleButton *btn, gpointer user_data) {
  BebestApp *app = (BebestApp *)user_data;
  if (app->syncing_tabs || !gtk_toggle_button_get_active(btn)) return;
  sync_switcher(app, TRUE);
  webkit_web_view_load_uri(app->web, APP_MAIL_URL);
}

static void on_reload_clicked(GtkButton *btn, gpointer user_data) {
  (void)btn;
  BebestApp *app = (BebestApp *)user_data;
  webkit_web_view_reload(app->web);
}

static gboolean on_decide_policy(WebKitWebView *web, WebKitPolicyDecision *decision, WebKitPolicyDecisionType type, gpointer user_data) {
  (void)web;
  BebestApp *app = (BebestApp *)user_data;
  if (type == WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION || type == WEBKIT_POLICY_DECISION_TYPE_NEW_WINDOW_ACTION) {
    WebKitNavigationPolicyDecision *nav = WEBKIT_NAVIGATION_POLICY_DECISION(decision);
    WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(nav);
    WebKitURIRequest *req = webkit_navigation_action_get_request(action);
    const char *uri = webkit_uri_request_get_uri(req);
    if (is_allowed_uri(uri)) {
      if (type == WEBKIT_POLICY_DECISION_TYPE_NEW_WINDOW_ACTION) {
        webkit_web_view_load_uri(app->web, uri);
        webkit_policy_decision_ignore(decision);
        return TRUE;
      }
      if (strstr(uri, "bebest.am/mail") != NULL) {
        sync_switcher(app, TRUE);
      } else if (webkit_navigation_action_get_navigation_type(action) == WEBKIT_NAVIGATION_TYPE_LINK_CLICKED) {
        sync_switcher(app, FALSE);
      }
      return FALSE;
    }
    if (uri && (g_str_has_prefix(uri, "https://") || g_str_has_prefix(uri, "mailto:"))) {
      gtk_show_uri_on_window(GTK_WINDOW(app->window), uri, GDK_CURRENT_TIME, NULL);
    }
    webkit_policy_decision_ignore(decision);
    return TRUE;
  }
  return FALSE;
}

static gboolean on_download_decide_destination(WebKitDownload *download, const gchar *suggested_filename, gpointer user_data) {
  BebestApp *app = (BebestApp *)user_data;
  const char *dl_dir = g_get_user_special_dir(G_USER_DIRECTORY_DOWNLOAD);
  if (!dl_dir) dl_dir = g_get_home_dir();
  const char *base_name = (suggested_filename && *suggested_filename) ? suggested_filename : "download";
  char *clean_base = g_path_get_basename(base_name);

  GtkFileChooserNative *chooser = gtk_file_chooser_native_new(
    "Save File",
    GTK_WINDOW(app->window),
    GTK_FILE_CHOOSER_ACTION_SAVE,
    "_Save",
    "_Cancel"
  );
  gtk_file_chooser_set_do_overwrite_confirmation(GTK_FILE_CHOOSER(chooser), TRUE);
  gtk_file_chooser_set_current_folder(GTK_FILE_CHOOSER(chooser), dl_dir);
  gtk_file_chooser_set_current_name(GTK_FILE_CHOOSER(chooser), clean_base);

  if (gtk_native_dialog_run(GTK_NATIVE_DIALOG(chooser)) == GTK_RESPONSE_ACCEPT) {
    char *uri = gtk_file_chooser_get_uri(GTK_FILE_CHOOSER(chooser));
    if (uri) {
      webkit_download_set_destination(download, uri);
      g_free(uri);
    }
  } else {
    webkit_download_cancel(download);
  }
  g_object_unref(chooser);
  g_free(clean_base);
  return TRUE;
}

static void on_download_started(WebKitWebContext *context, WebKitDownload *download, gpointer user_data) {
  (void)context;
  g_signal_connect(download, "decide-destination", G_CALLBACK(on_download_decide_destination), user_data);
}

static void on_activate(GtkApplication *gtk_app, gpointer user_data) {
  BebestApp *app = (BebestApp *)user_data;
  if (app->window) {
    gtk_window_present(GTK_WINDOW(app->window));
    return;
  }

  app->window = gtk_application_window_new(gtk_app);
  gtk_window_set_title(GTK_WINDOW(app->window), "Bebest PM");
  gtk_window_set_default_size(GTK_WINDOW(app->window), 1280, 840);
  gtk_widget_set_size_request(app->window, 880, 580);

  GtkWidget *header = gtk_header_bar_new();
  gtk_header_bar_set_show_close_button(GTK_HEADER_BAR(header), TRUE);
  gtk_header_bar_set_title(GTK_HEADER_BAR(header), "Bebest PM");

  GtkWidget *tab_box = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 0);
  gtk_style_context_add_class(gtk_widget_get_style_context(tab_box), "linked");

  GtkWidget *btn_pm = gtk_toggle_button_new_with_label("Bebest PM");
  GtkWidget *btn_mail = gtk_toggle_button_new_with_label("Mail Bebest");
  gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(btn_pm), TRUE);
  gtk_box_pack_start(GTK_BOX(tab_box), btn_pm, FALSE, FALSE, 0);
  gtk_box_pack_start(GTK_BOX(tab_box), btn_mail, FALSE, FALSE, 0);
  gtk_header_bar_pack_start(GTK_HEADER_BAR(header), tab_box);

  GtkWidget *btn_reload = gtk_button_new_from_icon_name("view-refresh-symbolic", GTK_ICON_SIZE_BUTTON);
  gtk_widget_set_tooltip_text(btn_reload, "Reload");
  gtk_header_bar_pack_end(GTK_HEADER_BAR(header), btn_reload);
  gtk_window_set_titlebar(GTK_WINDOW(app->window), header);

  app->btn_pm = GTK_TOGGLE_BUTTON(btn_pm);
  app->btn_mail = GTK_TOGGLE_BUTTON(btn_mail);

  char *data_dir = g_build_filename(g_get_user_data_dir(), "bebest-pm", NULL);
  char *cache_dir = g_build_filename(g_get_user_cache_dir(), "bebest-pm", NULL);
  char *cookie_file = g_build_filename(data_dir, "cookies.sqlite", NULL);
  g_mkdir_with_parents(data_dir, 0700);
  g_mkdir_with_parents(cache_dir, 0700);

  WebKitWebsiteDataManager *mgr = webkit_website_data_manager_new(
    "base-data-directory", data_dir,
    "base-cache-directory", cache_dir,
    NULL
  );
  WebKitWebContext *ctx = webkit_web_context_new_with_website_data_manager(mgr);
  WebKitCookieManager *cookies = webkit_web_context_get_cookie_manager(ctx);
  webkit_cookie_manager_set_persistent_storage(cookies, cookie_file, WEBKIT_COOKIE_PERSISTENT_STORAGE_SQLITE);
  g_signal_connect(ctx, "download-started", G_CALLBACK(on_download_started), app);

  GtkWidget *web_widget = webkit_web_view_new_with_context(ctx);
  app->web = WEBKIT_WEB_VIEW(web_widget);

  WebKitSettings *settings = webkit_web_view_get_settings(app->web);
  webkit_settings_set_user_agent_with_application_details(settings, "BebestPM-Linux", APP_VERSION);
  webkit_settings_set_enable_developer_extras(settings, FALSE);
  webkit_settings_set_javascript_can_open_windows_automatically(settings, FALSE);

  g_signal_connect(btn_pm, "toggled", G_CALLBACK(on_pm_toggled), app);
  g_signal_connect(btn_mail, "toggled", G_CALLBACK(on_mail_toggled), app);
  g_signal_connect(btn_reload, "clicked", G_CALLBACK(on_reload_clicked), app);
  g_signal_connect(app->web, "decide-policy", G_CALLBACK(on_decide_policy), app);

  gtk_container_add(GTK_CONTAINER(app->window), web_widget);
  gtk_widget_show_all(app->window);

  webkit_web_view_load_uri(app->web, APP_PM_URL);

  g_free(cookie_file);
  g_free(cache_dir);
  g_free(data_dir);
}

int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--version") == 0 || strcmp(argv[i], "-v") == 0) {
      g_print("Bebest PM Linux %s\n", APP_VERSION);
      return 0;
    }
  }
  BebestApp app_state = {0};
  GtkApplication *gtk_app = gtk_application_new("am.royalarm.bebestpm", G_APPLICATION_DEFAULT_FLAGS);
  g_signal_connect(gtk_app, "activate", G_CALLBACK(on_activate), &app_state);
  int status = g_application_run(G_APPLICATION(gtk_app), argc, argv);
  g_object_unref(gtk_app);
  return status;
}

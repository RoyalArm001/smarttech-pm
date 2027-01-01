## 2027-01-02 | Antigravity | Mail Bebest Windows V2.4 UI/UX Redesign & v2.5.3 Bridge Publication

- **Base Commit:** `e46e28d` (`main`, `v2.6`, Schema `036`, API `1`), plus bridge tag `v2.5.3` -> `96c3bdb`.
- **Objective:** Verify live `v2.5.3` bridge release availability for `bebest.am` (`v2.5.2`) auto-upgrade, then upgrade the **Mail Bebest** Windows desktop client (`desktop/windows/`) to **V2.4 (`2.4.0`, tag `mail-win-v2.4`)** with a polished Fluent/BlueMail UI/UX across Light and Dark themes.

### Changes Implemented
1. **Release Bridge Verification (`v2.5.3`):**
   - Confirmed `v2.5.3` (`96c3bdb`) published cleanly on GitHub Releases (`releases/latest` -> `v2.5.3`) with `smarttech-pm.json` (`15,857,712` bytes, SHA-256 `104832c1019c88297ee06dcc0e9e79f08e948c1cd65f6aea8722e89e8c6813c4`) and `SHA256SUMS.txt`.
2. **Mail Bebest Windows V2.4 UI/UX (`desktop/windows/`):**
   - **`MailBebest.csproj`:** Bumped `<Version>2.3.0</Version>` to `<Version>2.4.0</Version>`.
   - **`MainWindow.xaml` & `MainWindow.xaml.cs`:** Implemented Fluent Light/Dark brush tokens (`HeaderBg`, `AccentBrush`, `AccentHoverBrush`, `AccentSoftBrush`, `ScrollThumbBrush`), custom thin `ScrollBar`, rounded `TextBox`/`PasswordBox`/`ComboBox`/`ComboBoxItem`/`ListBoxItem` templates, widened `84px` left navigation rail, unified `54px` command bar (`Accounts`, `LockPinTopBtn`, `NewMail`), `Folder.BadgeVisibility`, `Letter.PreviewText`/`PreviewVisibility`, `Letters` context menu, Reader card with `CopySenderEmailClick`, live theme-aware `SetResourceReference` attachment/link chips, and floating `ToastBanner`.
   - **`MainWindow.BlueMail.cs` & `BlueMailHelpers.cs`:** Extended `PmTaskRow` (`PriorityColor`, `StatusColor`, `IsOverdue`, `DueDay`, `DueMonth`, `UrgencyColor`) and `PmProjectRow` (`DoneTasks`, `ProgressPct`), updated Contact row quick Email/Task buttons, detail avatar badge + single-row action pills (`CopyContactEmailClick`), PM 4-KPI summary counters (`PmKpiProjects`, `PmKpiOpenTasks`, `PmKpiOverdue`, `PmKpiContacts`), and project `ProgressBar` cards.
   - **`SettingsWindow.cs` & `Composer.cs`:** Propagated `ScrollBar`, `PasswordBox`, `ComboBox`, `ComboBoxItem`, and Accent/Header resources cleanly and themed attachment chips.
   - **`Smoke.cs`:** Extended automated verification for unread folder badges, letter preview snippets, active reader view in dark/light themes, contacts detail card, calendar, tasks, and PM KPI counters.

### Verification
- `dotnet build desktop/windows -c Debug`: `0 Warning(s)`, `0 Error(s)`.
- `MailBebest.exe --test`: `SMOKE_EXIT=0` (`PASS`), visually inspected all 9 rendered screenshots (`login`, `login-manual`, `notifications`, `contacts`, `calendar`, `tasks`, `pm`, `mail-dark`, `mail`).
- `./desktop/windows/build.ps1`: Packaged `MailBebest-2.4.0-full.nupkg`, `MailBebest-win.msi`, `MailBebest-win-Setup.exe`, and `releases.win.json`.

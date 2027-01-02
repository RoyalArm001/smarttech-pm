using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;

namespace MailBebest;

public partial class MainWindow
{
    internal enum CalendarViewMode { Day, ThreeDays, WorkWeek, Week, Month, Agenda }

    CalendarViewMode calendarMode = CalendarViewMode.Month;
    DateTime calendarFocusDate = DateTime.Today;
    DateTime calendarMiniMonth = new(DateTime.Today.Year, DateTime.Today.Month, 1);
    bool calOnlyMine;
    bool calShowDone;
    long? calProjectFilter;

    internal int CalendarRenderedEventsCount { get; private set; }
    internal int CalendarDayCellsCount { get; private set; }

    CultureInfo CalendarCulture => Ui.Language switch {
        "hy" => CultureInfo.GetCultureInfo("hy-AM"),
        "ru" => CultureInfo.GetCultureInfo("ru-RU"),
        _ => CultureInfo.GetCultureInfo("en-US"),
    };

    string[] ShortWeekdayLetters() => Ui.Language switch {
        "hy" => ["Ե", "Ե", "Չ", "Հ", "Ո", "Շ", "Կ"],
        "ru" => ["П", "В", "С", "Ч", "П", "С", "В"],
        _ => ["M", "T", "W", "T", "F", "S", "S"],
    };

    string[] ColumnWeekdayNames() => Ui.Language switch {
        "hy" => ["Երկ", "Երք", "Չրք", "Հնգ", "Ուրբ", "Շբթ", "Կիր"],
        "ru" => ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"],
        _ => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
    };

    static DateTime StartOfWeekMonday(DateTime date)
    {
        int offset = ((int)date.DayOfWeek + 6) % 7;
        return date.Date.AddDays(-offset);
    }

    List<PmTaskRow> FilteredCalendarTasks()
    {
        string q = (CalendarSearchBox?.Text ?? "").Trim();
        return pmTasks
            .Where(t => t.DueDate.HasValue)
            .Where(t => calShowDone || t.Status != "done")
            .Where(t => !calOnlyMine || pmMeId <= 0 || t.AssigneeId == pmMeId)
            .Where(t => !calProjectFilter.HasValue || t.ProjectId == calProjectFilter.Value)
            .Where(t => q.Length == 0
                || t.Title.Contains(q, StringComparison.OrdinalIgnoreCase)
                || t.ProjectName.Contains(q, StringComparison.OrdinalIgnoreCase)
                || t.AssigneeName.Contains(q, StringComparison.OrdinalIgnoreCase))
            .OrderBy(t => t.DueDate)
            .ToList();
    }

    static Brush BrushFromHex(string hex, Brush fallback)
    {
        try { return new SolidColorBrush((Color)ColorConverter.ConvertFromString(hex)); }
        catch { return fallback; }
    }

    Brush ResBrush(string key, Color fallback) => Resources[key] as Brush ?? new SolidColorBrush(fallback);

    internal void SetCalendarMode(CalendarViewMode mode)
    {
        calendarMode = mode;
        RefreshCalendarUi();
    }

    void CalModeDayClick(object sender, RoutedEventArgs e) => SetCalendarMode(CalendarViewMode.Day);
    void CalMode3DaysClick(object sender, RoutedEventArgs e) => SetCalendarMode(CalendarViewMode.ThreeDays);
    void CalModeWorkWeekClick(object sender, RoutedEventArgs e) => SetCalendarMode(CalendarViewMode.WorkWeek);
    void CalModeWeekClick(object sender, RoutedEventArgs e) => SetCalendarMode(CalendarViewMode.Week);
    void CalModeMonthClick(object sender, RoutedEventArgs e) => SetCalendarMode(CalendarViewMode.Month);
    void CalModeAgendaClick(object sender, RoutedEventArgs e) => SetCalendarMode(CalendarViewMode.Agenda);

    void CalTodayClick(object sender, RoutedEventArgs e)
    {
        calendarFocusDate = DateTime.Today;
        calendarMiniMonth = new DateTime(calendarFocusDate.Year, calendarFocusDate.Month, 1);
        RefreshCalendarUi();
    }

    void CalMiniPrevClick(object sender, RoutedEventArgs e)
    {
        calendarMiniMonth = calendarMiniMonth.AddMonths(-1);
        RenderMiniCalendar();
    }

    void CalMiniNextClick(object sender, RoutedEventArgs e)
    {
        calendarMiniMonth = calendarMiniMonth.AddMonths(1);
        RenderMiniCalendar();
    }

    void CalPrevClick(object sender, RoutedEventArgs e)
    {
        calendarFocusDate = calendarMode switch {
            CalendarViewMode.Day => calendarFocusDate.AddDays(-1),
            CalendarViewMode.ThreeDays => calendarFocusDate.AddDays(-3),
            CalendarViewMode.WorkWeek => calendarFocusDate.AddDays(-7),
            CalendarViewMode.Week => calendarFocusDate.AddDays(-7),
            _ => calendarFocusDate.AddMonths(-1),
        };
        calendarMiniMonth = new DateTime(calendarFocusDate.Year, calendarFocusDate.Month, 1);
        RefreshCalendarUi();
    }

    void CalNextClick(object sender, RoutedEventArgs e)
    {
        calendarFocusDate = calendarMode switch {
            CalendarViewMode.Day => calendarFocusDate.AddDays(1),
            CalendarViewMode.ThreeDays => calendarFocusDate.AddDays(3),
            CalendarViewMode.WorkWeek => calendarFocusDate.AddDays(7),
            CalendarViewMode.Week => calendarFocusDate.AddDays(7),
            _ => calendarFocusDate.AddMonths(1),
        };
        calendarMiniMonth = new DateTime(calendarFocusDate.Year, calendarFocusDate.Month, 1);
        RefreshCalendarUi();
    }

    void CalFilterChanged(object sender, RoutedEventArgs e)
    {
        calOnlyMine = CalMyTasksCheck?.IsChecked == true;
        calShowDone = CalShowDoneCheck?.IsChecked == true;
        RefreshCalendarUi();
    }

    void CalendarSearchChanged(object sender, TextChangedEventArgs e) => RefreshCalendarUi();

    void NewCalTaskClick(object sender, RoutedEventArgs e) =>
        OpenQuickTaskDialog("", "", pmMeId > 0 ? pmMeId : null, calendarFocusDate);

    internal void RefreshCalendarUi()
    {
        if (CalendarModuleGrid == null || CalendarMainGrid == null) return;

        UpdateCalendarModeButtons();
        var tasks = FilteredCalendarTasks();
        CalendarRenderedEventsCount = tasks.Count;

        RenderMiniCalendar(tasks);
        RenderCalendarSidebarSources();

        if (CalendarMainTitle != null) {
            CalendarMainTitle.Text = calendarMode switch {
                CalendarViewMode.Day => calendarFocusDate.ToString("d MMMM yyyy", CalendarCulture),
                CalendarViewMode.ThreeDays => $"{calendarFocusDate.ToString("d MMM", CalendarCulture)} – {calendarFocusDate.AddDays(2).ToString("d MMM yyyy", CalendarCulture)}",
                CalendarViewMode.WorkWeek => $"{StartOfWeekMonday(calendarFocusDate).ToString("d MMM", CalendarCulture)} – {StartOfWeekMonday(calendarFocusDate).AddDays(4).ToString("d MMM yyyy", CalendarCulture)}",
                CalendarViewMode.Week => $"{StartOfWeekMonday(calendarFocusDate).ToString("d MMM", CalendarCulture)} – {StartOfWeekMonday(calendarFocusDate).AddDays(6).ToString("d MMM yyyy", CalendarCulture)}",
                _ => calendarFocusDate.ToString("MMMM yyyy", CalendarCulture),
            };
        }

        CalendarMonthViewHost.Visibility = calendarMode == CalendarViewMode.Month ? Visibility.Visible : Visibility.Collapsed;
        CalendarColumnsHost.Visibility = calendarMode is CalendarViewMode.Day or CalendarViewMode.ThreeDays or CalendarViewMode.WorkWeek or CalendarViewMode.Week
            ? Visibility.Visible : Visibility.Collapsed;
        CalendarAgendaPanel.Visibility = calendarMode == CalendarViewMode.Agenda ? Visibility.Visible : Visibility.Collapsed;

        switch (calendarMode) {
            case CalendarViewMode.Month:
                RenderMonthGrid(tasks);
                break;
            case CalendarViewMode.Day:
                RenderColumnsGrid(tasks, calendarFocusDate.Date, 1);
                break;
            case CalendarViewMode.ThreeDays:
                RenderColumnsGrid(tasks, calendarFocusDate.Date, 3);
                break;
            case CalendarViewMode.WorkWeek:
                RenderColumnsGrid(tasks, StartOfWeekMonday(calendarFocusDate), 5);
                break;
            case CalendarViewMode.Week:
                RenderColumnsGrid(tasks, StartOfWeekMonday(calendarFocusDate), 7);
                break;
            case CalendarViewMode.Agenda:
                RenderAgendaList(tasks);
                break;
        }
    }

    void UpdateCalendarModeButtons()
    {
        var card = ResBrush("CardBg", Colors.White);
        var text = ResBrush("TextBrush", Colors.Black);
        var sub = ResBrush("muted", Colors.Gray);
        void StyleTab(Button? b, bool active) {
            if (b == null) return;
            b.Background = active ? card : Brushes.Transparent;
            b.Foreground = active ? text : sub;
            b.FontWeight = active ? FontWeights.SemiBold : FontWeights.Normal;
        }
        StyleTab(CalModeDayBtn, calendarMode == CalendarViewMode.Day);
        StyleTab(CalMode3DaysBtn, calendarMode == CalendarViewMode.ThreeDays);
        StyleTab(CalModeWorkWeekBtn, calendarMode == CalendarViewMode.WorkWeek);
        StyleTab(CalModeWeekBtn, calendarMode == CalendarViewMode.Week);
        StyleTab(CalModeMonthBtn, calendarMode == CalendarViewMode.Month);
        StyleTab(CalModeAgendaBtn, calendarMode == CalendarViewMode.Agenda);
    }

    void RenderMiniCalendar(List<PmTaskRow>? filteredTasks = null)
    {
        if (CalendarMiniGrid == null || CalendarMiniDows == null || CalendarMiniTitle == null) return;
        filteredTasks ??= FilteredCalendarTasks();

        CalendarMiniTitle.Text = calendarMiniMonth.ToString("MMMM yyyy", CalendarCulture);

        CalendarMiniDows.Children.Clear();
        foreach (string letter in ShortWeekdayLetters()) {
            CalendarMiniDows.Children.Add(new TextBlock {
                Text = letter,
                FontSize = 10.5,
                FontWeight = FontWeights.SemiBold,
                Foreground = ResBrush("muted", Colors.Gray),
                HorizontalAlignment = HorizontalAlignment.Center,
                Margin = new Thickness(0, 2, 0, 4),
            });
        }

        var datedSet = new HashSet<DateTime>(filteredTasks.Where(t => t.DueDate.HasValue).Select(t => t.DueDate!.Value.Date));
        DateTime gridStart = StartOfWeekMonday(calendarMiniMonth);

        CalendarMiniGrid.Children.Clear();
        for (int i = 0; i < 42; i++) {
            DateTime d = gridStart.AddDays(i);
            bool inMonth = d.Month == calendarMiniMonth.Month && d.Year == calendarMiniMonth.Year;
            bool isToday = d.Date == DateTime.Today;
            bool isSelected = d.Date == calendarFocusDate.Date;
            bool hasTasks = datedSet.Contains(d.Date);

            var circle = new Border {
                Width = 24,
                Height = 24,
                CornerRadius = new CornerRadius(12),
                Background = isToday
                    ? ResBrush("AccentBrush", Colors.DodgerBlue)
                    : (isSelected ? ResBrush("HoverBrush", Colors.LightGray) : Brushes.Transparent),
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center,
            };

            var stack = new StackPanel { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center };
            stack.Children.Add(new TextBlock {
                Text = d.Day.ToString(),
                FontSize = 11,
                FontWeight = (isToday || isSelected) ? FontWeights.Bold : FontWeights.Normal,
                Foreground = isToday
                    ? Brushes.White
                    : (inMonth ? ResBrush("TextBrush", Colors.White) : ResBrush("muted", Colors.Gray)),
                Opacity = inMonth || isToday ? 1.0 : 0.45,
                HorizontalAlignment = HorizontalAlignment.Center,
            });
            if (hasTasks && !isToday) {
                stack.Children.Add(new Border {
                    Width = 4, Height = 4, CornerRadius = new CornerRadius(2),
                    Background = ResBrush("AccentBrush", Colors.DodgerBlue),
                    HorizontalAlignment = HorizontalAlignment.Center,
                    Margin = new Thickness(0, 1, 0, 0),
                });
            }
            circle.Child = stack;

            var btn = new Button {
                Content = circle,
                Padding = new Thickness(0),
                Margin = new Thickness(1),
                Background = Brushes.Transparent,
                BorderThickness = new Thickness(0),
                Tag = d,
            };
            btn.Click += (_, _) => {
                calendarFocusDate = d;
                calendarMiniMonth = new DateTime(d.Year, d.Month, 1);
                RefreshCalendarUi();
            };
            CalendarMiniGrid.Children.Add(btn);
        }
    }

    void RenderCalendarSidebarSources()
    {
        if (CalendarProjectsList == null) return;
        CalendarProjectsList.Children.Clear();

        var palette = new[] { "#3B82F6", "#10B981", "#F59E0B", "#8B5CF6", "#EC4899", "#06B6D4" };
        int idx = 0;
        foreach (var proj in pmProjects) {
            int datedCount = pmTasks.Count(t => t.ProjectId == proj.Id && t.DueDate.HasValue && (calShowDone || t.Status != "done"));
            string colorHex = palette[idx++ % palette.Length];
            bool selected = calProjectFilter == proj.Id;

            var row = new DockPanel { Margin = new Thickness(2, 2, 2, 2) };
            var dot = new Border {
                Width = 9, Height = 9, CornerRadius = new CornerRadius(4.5),
                Background = BrushFromHex(colorHex, ResBrush("AccentBrush", Colors.DodgerBlue)),
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 8, 0),
            };
            var countTxt = new TextBlock {
                Text = datedCount > 0 ? datedCount.ToString() : "",
                FontSize = 11,
                Foreground = ResBrush("muted", Colors.Gray),
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(6, 0, 0, 0),
            };
            DockPanel.SetDock(dot, Dock.Left);
            DockPanel.SetDock(countTxt, Dock.Right);
            row.Children.Add(dot);
            row.Children.Add(countTxt);
            row.Children.Add(new TextBlock {
                Text = proj.Name,
                FontSize = 12,
                FontWeight = selected ? FontWeights.SemiBold : FontWeights.Normal,
                Foreground = selected ? ResBrush("AccentBrush", Colors.DodgerBlue) : ResBrush("SubTextBrush", Colors.Gray),
                TextTrimming = TextTrimming.CharacterEllipsis,
                VerticalAlignment = VerticalAlignment.Center,
            });

            var btn = new Button {
                Content = row,
                Padding = new Thickness(6, 5, 6, 5),
                HorizontalContentAlignment = HorizontalAlignment.Stretch,
                Background = selected ? ResBrush("AccentSoftBrush", Colors.LightBlue) : Brushes.Transparent,
            };
            long pid = proj.Id;
            btn.Click += (_, _) => {
                calProjectFilter = calProjectFilter == pid ? null : pid;
                RefreshCalendarUi();
            };
            CalendarProjectsList.Children.Add(btn);
        }

        if (CalendarSourcesEmpty != null) {
            CalendarSourcesEmpty.Visibility = pmProjects.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        }
    }

    void RenderMonthGrid(List<PmTaskRow> tasks)
    {
        if (CalendarMonthDows == null || CalendarMainGrid == null) return;

        CalendarMonthDows.Children.Clear();
        foreach (string dayName in ShortWeekdayLetters()) {
            CalendarMonthDows.Children.Add(new TextBlock {
                Text = dayName,
                FontSize = 11.5,
                FontWeight = FontWeights.SemiBold,
                Foreground = ResBrush("muted", Colors.Gray),
                HorizontalAlignment = HorizontalAlignment.Center,
                Margin = new Thickness(0, 6, 0, 6),
            });
        }

        var byDate = tasks
            .Where(t => t.DueDate.HasValue)
            .GroupBy(t => t.DueDate!.Value.Date)
            .ToDictionary(g => g.Key, g => g.OrderBy(t => t.DueDate!.Value).ToList());

        DateTime firstOfMonth = new(calendarFocusDate.Year, calendarFocusDate.Month, 1);
        DateTime gridStart = StartOfWeekMonday(firstOfMonth);
        var lineBrush = ResBrush("LineBrush", Colors.Gray);
        var cellBg = ResBrush("HeaderBg", Colors.White);
        var outBg = ResBrush("AppBg", Colors.WhiteSmoke);
        var selBg = ResBrush("RowHoverBrush", Colors.AliceBlue);
        var accent = ResBrush("AccentBrush", Colors.DodgerBlue);
        var textBrush = ResBrush("TextBrush", Colors.Black);
        var mutedBrush = ResBrush("muted", Colors.Gray);

        CalendarMainGrid.Children.Clear();
        CalendarDayCellsCount = 42;

        for (int i = 0; i < 42; i++) {
            DateTime d = gridStart.AddDays(i);
            bool inMonth = d.Month == firstOfMonth.Month && d.Year == firstOfMonth.Year;
            bool isToday = d.Date == DateTime.Today;
            bool isSelected = d.Date == calendarFocusDate.Date;

            var dayBorder = new Border {
                Background = isSelected ? selBg : (inMonth ? cellBg : outBg),
                BorderBrush = lineBrush,
                BorderThickness = new Thickness(i % 7 == 0 ? 0 : 1, 1, 0, 0),
                Padding = new Thickness(6, 5, 6, 5),
                ClipToBounds = true,
            };

            var stack = new StackPanel();
            var dayNumCircle = new Border {
                MinWidth = 24,
                Height = 24,
                CornerRadius = new CornerRadius(12),
                Padding = new Thickness(5, 0, 5, 0),
                Background = isToday ? accent : Brushes.Transparent,
                HorizontalAlignment = HorizontalAlignment.Center,
                Margin = new Thickness(0, 0, 0, 4),
            };
            dayNumCircle.Child = new TextBlock {
                Text = d.Day == 1 && !inMonth ? d.ToString("MMM d", CalendarCulture) : d.Day.ToString(),
                FontSize = 11.5,
                FontWeight = isToday ? FontWeights.Bold : (inMonth ? FontWeights.SemiBold : FontWeights.Normal),
                Foreground = isToday ? Brushes.White : (inMonth ? textBrush : mutedBrush),
                Opacity = inMonth || isToday ? 1.0 : 0.45,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center,
            };
            stack.Children.Add(dayNumCircle);

            if (byDate.TryGetValue(d.Date, out var dayTasks)) {
                int maxChips = 3;
                foreach (var task in dayTasks.Take(maxChips)) {
                    stack.Children.Add(BuildCalendarEventChip(task, compact: true));
                }
                if (dayTasks.Count > maxChips) {
                    var moreBtn = new Button {
                        Content = new TextBlock {
                            Text = Ui.T("calMore", dayTasks.Count - maxChips),
                            FontSize = 10.5,
                            FontWeight = FontWeights.SemiBold,
                            Foreground = accent,
                        },
                        Padding = new Thickness(4, 1, 4, 1),
                        Background = Brushes.Transparent,
                        HorizontalContentAlignment = HorizontalAlignment.Left,
                    };
                    DateTime clickedDay = d;
                    moreBtn.Click += (_, args) => {
                        args.Handled = true;
                        calendarFocusDate = clickedDay;
                        SetCalendarMode(CalendarViewMode.Day);
                    };
                    stack.Children.Add(moreBtn);
                }
            }

            dayBorder.Child = stack;
            DateTime cellDate = d;
            dayBorder.MouseLeftButtonDown += (_, args) => {
                if (args.ClickCount == 2) {
                    OpenQuickTaskDialog("", "", pmMeId > 0 ? pmMeId : null, cellDate);
                } else {
                    calendarFocusDate = cellDate;
                    calendarMiniMonth = new DateTime(cellDate.Year, cellDate.Month, 1);
                    RefreshCalendarUi();
                }
            };
            CalendarMainGrid.Children.Add(dayBorder);
        }
    }

    UIElement BuildCalendarEventChip(PmTaskRow task, bool compact)
    {
        var stripeBrush = BrushFromHex(task.IsOverdue ? "#EF4444" : task.PriorityColor, ResBrush("AccentBrush", Colors.DodgerBlue));
        var pillBg = ResBrush("AccentSoftBrush", Color.FromRgb(226, 238, 255));
        string timePrefix = (task.DueDate.HasValue && (task.DueDate.Value.Hour != 0 || task.DueDate.Value.Minute != 0))
            ? $"{task.DueDate.Value:HH:mm} " : "";

        var row = new DockPanel();
        var bar = new Border {
            Width = 3.5,
            CornerRadius = new CornerRadius(1.75),
            Background = stripeBrush,
            Margin = new Thickness(0, 1, 5, 1),
        };
        DockPanel.SetDock(bar, Dock.Left);
        row.Children.Add(bar);

        var titleText = new TextBlock {
            Text = timePrefix + task.Title,
            FontSize = compact ? 11 : 12,
            FontWeight = FontWeights.SemiBold,
            Foreground = ResBrush("TextBrush", Colors.Black),
            TextTrimming = TextTrimming.CharacterEllipsis,
            TextDecorations = task.Status == "done" ? TextDecorations.Strikethrough : null,
            Opacity = task.Status == "done" ? 0.65 : 1.0,
        };
        row.Children.Add(titleText);

        var btn = new Button {
            Content = row,
            ToolTip = $"{task.Title}\n{task.SummaryLine}",
            Background = pillBg,
            BorderThickness = new Thickness(0),
            Padding = new Thickness(5, compact ? 2 : 4, 6, compact ? 2 : 4),
            Margin = new Thickness(0, 0, 0, 3),
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Tag = task,
        };
        btn.Click += (_, args) => {
            args.Handled = true;
            OpenCalendarTaskModal(task);
        };
        return btn;
    }

    void RenderColumnsGrid(List<PmTaskRow> tasks, DateTime startDate, int dayCount)
    {
        if (CalendarColumnsHeader == null || CalendarColumnsAllDay == null || CalendarColumnsHours == null) return;

        CalendarColumnsHeader.ColumnDefinitions.Clear();
        CalendarColumnsAllDay.ColumnDefinitions.Clear();
        CalendarColumnsHours.ColumnDefinitions.Clear();
        CalendarColumnsHours.RowDefinitions.Clear();
        CalendarColumnsHeader.Children.Clear();
        CalendarColumnsAllDay.Children.Clear();
        CalendarColumnsHours.Children.Clear();

        // Time gutter column
        CalendarColumnsHeader.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(58) });
        CalendarColumnsAllDay.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(58) });
        CalendarColumnsHours.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(58) });

        var allDayGutter = new TextBlock {
            Text = Ui.T("calAllDay"),
            FontSize = 10,
            Foreground = ResBrush("muted", Colors.Gray),
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
        };
        CalendarColumnsAllDay.Children.Add(allDayGutter);

        var dowNames = ColumnWeekdayNames();
        var lineBrush = ResBrush("LineBrush", Colors.Gray);
        var accent = ResBrush("AccentBrush", Colors.DodgerBlue);
        var textBrush = ResBrush("TextBrush", Colors.Black);
        var mutedBrush = ResBrush("muted", Colors.Gray);

        for (int c = 0; c < dayCount; c++) {
            CalendarColumnsHeader.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            CalendarColumnsAllDay.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            CalendarColumnsHours.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

            DateTime day = startDate.AddDays(c);
            bool isToday = day.Date == DateTime.Today;
            string dow = dowNames[((int)day.DayOfWeek + 6) % 7];

            var hdr = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 6, 0, 6) };
            hdr.Children.Add(new TextBlock {
                Text = dow + "  ",
                FontSize = 12,
                Foreground = isToday ? accent : mutedBrush,
                FontWeight = FontWeights.SemiBold,
                VerticalAlignment = VerticalAlignment.Center,
            });
            var numBadge = new Border {
                MinWidth = 24, Height = 24, CornerRadius = new CornerRadius(12), Padding = new Thickness(5, 0, 5, 0),
                Background = isToday ? accent : Brushes.Transparent,
            };
            numBadge.Child = new TextBlock {
                Text = day.Day.ToString(),
                FontSize = 12,
                FontWeight = FontWeights.Bold,
                Foreground = isToday ? Brushes.White : textBrush,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center,
            };
            hdr.Children.Add(numBadge);
            var hdrWrap = new Border { Child = hdr, BorderBrush = lineBrush, BorderThickness = new Thickness(1, 0, 0, 1) };
            Grid.SetColumn(hdrWrap, c + 1);
            CalendarColumnsHeader.Children.Add(hdrWrap);

            // All-day / date-only tasks (00:00) for this day
            var dayTasks = tasks.Where(t => t.DueDate.HasValue && t.DueDate.Value.Date == day.Date).ToList();
            var allDayList = new StackPanel { Margin = new Thickness(4, 3, 4, 3) };
            foreach (var t in dayTasks.Where(x => x.DueDate!.Value.Hour == 0 && x.DueDate!.Value.Minute == 0)) {
                allDayList.Children.Add(BuildCalendarEventChip(t, compact: false));
            }
            var allDayCell = new Border { Child = allDayList, BorderBrush = lineBrush, BorderThickness = new Thickness(1, 0, 0, 1), MinHeight = 30 };
            Grid.SetColumn(allDayCell, c + 1);
            CalendarColumnsAllDay.Children.Add(allDayCell);
        }

        // 24 hour rows
        for (int hr = 0; hr < 24; hr++) {
            CalendarColumnsHours.RowDefinitions.Add(new RowDefinition { Height = new GridLength(46) });
            var hrLbl = new TextBlock {
                Text = $"{hr:00}:00",
                FontSize = 10.5,
                Foreground = mutedBrush,
                HorizontalAlignment = HorizontalAlignment.Right,
                Margin = new Thickness(0, 2, 8, 0),
            };
            Grid.SetRow(hrLbl, hr);
            Grid.SetColumn(hrLbl, 0);
            CalendarColumnsHours.Children.Add(hrLbl);

            for (int c = 0; c < dayCount; c++) {
                DateTime day = startDate.AddDays(c);
                int hourCapture = hr;
                var slotTasks = tasks
                    .Where(t => t.DueDate.HasValue && t.DueDate.Value.Date == day.Date && (t.DueDate.Value.Hour != 0 || t.DueDate.Value.Minute != 0) && t.DueDate.Value.Hour == hr)
                    .ToList();
                var slotStack = new StackPanel { Margin = new Thickness(3, 2, 3, 2) };
                foreach (var t in slotTasks) slotStack.Children.Add(BuildCalendarEventChip(t, compact: false));

                var cell = new Border {
                    Child = slotStack,
                    BorderBrush = lineBrush,
                    BorderThickness = new Thickness(1, 1, 0, 0),
                    Background = Brushes.Transparent,
                };
                cell.MouseLeftButtonDown += (_, args) => {
                    if (args.ClickCount == 2) {
                        OpenQuickTaskDialog("", "", pmMeId > 0 ? pmMeId : null, day.Date.AddHours(hourCapture));
                    }
                };
                Grid.SetRow(cell, hr);
                Grid.SetColumn(cell, c + 1);
                CalendarColumnsHours.Children.Add(cell);
            }
        }

        CalendarDayCellsCount = dayCount;
        CalendarColumnsScroll.ScrollToVerticalOffset(8 * 46);
    }

    void RenderAgendaList(List<PmTaskRow> tasks)
    {
        if (CalendarAgendaList == null || CalendarAgendaEmpty == null) return;
        CalendarAgendaList.ItemsSource = tasks;
        CalendarAgendaEmpty.Visibility = tasks.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        CalendarDayCellsCount = tasks.Count;
    }

    void OpenCalendarTaskModal(PmTaskRow task)
    {
        var dlg = new Window {
            Title = task.Title,
            Width = 460,
            SizeToContent = SizeToContent.Height,
            WindowStartupLocation = WindowStartupLocation.CenterOwner,
            Owner = this,
            Background = ResBrush("CardBg", Colors.White),
            Foreground = ResBrush("TextBrush", Colors.Black),
            FontSize = 14,
        };
        var root = new StackPanel { Margin = new Thickness(20) };
        root.Children.Add(new TextBlock { Text = task.Title, FontSize = 18, FontWeight = FontWeights.Bold, TextWrapping = TextWrapping.Wrap });
        root.Children.Add(new TextBlock {
            Text = task.SummaryLine,
            FontSize = 12.5,
            Foreground = ResBrush("muted", Colors.Gray),
            Margin = new Thickness(0, 6, 0, 10),
            TextWrapping = TextWrapping.Wrap,
        });
        if (!string.IsNullOrWhiteSpace(task.AssigneeName)) {
            root.Children.Add(new TextBlock { Text = $"{task.AssigneeName} ({task.AssigneeEmail})", FontSize = 12.5, Margin = new Thickness(0, 0, 0, 8) });
        }
        if (!string.IsNullOrWhiteSpace(task.Description)) {
            root.Children.Add(new Border {
                Background = ResBrush("InputBg", Colors.WhiteSmoke),
                CornerRadius = new CornerRadius(9),
                Padding = new Thickness(12, 10, 12, 10),
                Margin = new Thickness(0, 2, 0, 14),
                Child = new TextBlock { Text = task.Description, TextWrapping = TextWrapping.Wrap, FontSize = 13 },
            });
        }

        var actions = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right };
        if (!string.IsNullOrWhiteSpace(task.AssigneeEmail)) {
            var emailBtn = new Button { Content = "✉ " + Ui.T("emailAssignee"), Margin = new Thickness(0, 0, 8, 0) };
            emailBtn.Click += (_, _) => {
                dlg.Close();
                SwitchModule("mail");
                Compose(ComposeMode.New, task.AssigneeEmail, task.Title);
            };
            actions.Children.Add(emailBtn);
        }
        if (task.Status != "done" && !offline && api.HasSession) {
            var doneBtn = new Button { Content = Ui.T("completeIcon"), Style = (Style)Resources["Blue"] };
            doneBtn.Click += async (_, _) => {
                doneBtn.IsEnabled = false;
                try {
                    await api.CompletePmTaskAsync(task.Id);
                    await SyncPmStateAsync();
                    Feedback(Ui.T("task0Completed", task.Title));
                    dlg.Close();
                } catch (Exception ex) {
                    MessageBox.Show(dlg, ex.Message, "Bebest PM");
                    doneBtn.IsEnabled = true;
                }
            };
            actions.Children.Add(doneBtn);
        }
        root.Children.Add(actions);
        dlg.Content = root;
        dlg.ShowDialog();
    }
}

import { useApp } from "./context/useApp";
import ErrorBoundary from "./components/ErrorBoundary";
import PasscodeLockScreen from "./components/PasscodeLockScreen";
import { Keyboard, Menu } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo } from "react";
import { formatShortcutBinding, shortcutMatchesEvent } from "./utils/shortcuts";

// Each view's dynamic import is named so it can also be called directly (see
// the idle-time prefetch effect below) without duplicating the module
// specifier — the loader caches an already-fetched module, so calling the
// same import() again for the real lazy() render is instant, not a re-fetch.

// Lazy: pulls in AuthScreen.module.css (12.8KB) + ProfileButton, which every
// already-signed-in session downloaded and never used.
const importAuthScreen = () => import("./components/AuthScreen");
const importSidebar = () => import("./components/Sidebar");
const importTodoList = () => import("./components/TodoList");
const importTrashView = () => import("./components/TrashView");
const importConnectionView = () => import("./components/ConnectionView");
const importSearchView = () => import("./components/SearchView");
const importGraphView = () => import("./components/GraphView");
const importReminderView = () => import("./components/ReminderView");
const importReminderAlarmModal = () => import("./components/ReminderAlarmModal");
const importSettingsView = () => import("./components/SettingsView");

const AuthScreen = lazy(importAuthScreen);
const Sidebar = lazy(importSidebar);
const TodoList = lazy(importTodoList);
const TrashView = lazy(importTrashView);
const ConnectionView = lazy(importConnectionView);
const SearchView = lazy(importSearchView);
const GraphView = lazy(importGraphView);
const ReminderView = lazy(importReminderView);
const ReminderAlarmModal = lazy(importReminderAlarmModal);
const SettingsView = lazy(importSettingsView);

// Every first visit to a view this session pays its JS-chunk download cost
// (e.g. SettingsView ~23.5KB) since none of this was prefetched before. Warm
// the module cache for the sidebar-nav views once the browser is idle after
// first paint, so switching between them later resolves instantly instead of
// showing the Suspense fallback while it downloads.
// GraphView is deliberately excluded: it statically imports sync/graphLayout,
// which statically imports @supabase/supabase-js (166KB) regardless of REST
// vs. sync mode — prefetching it here would make every visitor download that
// even if they never open GraphPlan. It stays purely on-demand.
const prefetchRemainingViews = () => {
  for (const importView of [
    importSidebar,
    importTodoList,
    importTrashView,
    importConnectionView,
    importSearchView,
    importReminderView,
    importSettingsView,
  ]) {
    void importView().catch(() => undefined);
  }
};

const SHORTCUT_ACTIONS = [
  ["search", "Open Search"],
  ["newTask", "Create a new task in the current group"],
  ["todos", "Open group tasks"],
  ["connections", "Open Connections"],
  ["graph", "Open GraphPlan"],
  ["planner", "Open Agenda"],
  ["settings", "Open Settings"],
  ["fullscreenGraph", "Toggle GraphPlan fullscreen"],
  ["help", "Open or close this shortcut list"],
] as const;

export default function App() {
  const {
    currentView,
    loading,
    sidebarOpen,
    setSidebarOpen,
    activeReminderAlarm,
    stopReminderAlarm,
    setCurrentView,
    selectedGroupId,
    settings,
    shortcutHelpOpen,
    setShortcutHelpOpen,
    authReady,
    session,
    syncEnabled,
    passcodeLocked,
  } = useApp();

  useEffect(() => {
    const ric = window.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 1500));
    const cic = window.cancelIdleCallback ?? window.clearTimeout;
    const handle = ric(prefetchRemainingViews);
    return () => cic(handle as number);
  }, []);

  useEffect(() => {
    if (!settings.showShortcutHintsOnStart) return;
    // Matches the `lg` breakpoint the shell's sidebar/mobile-header split
    // uses (Sidebar.tsx), so "mobile-ish" means the same thing everywhere.
    if (typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches) return;
    const seenKey = "nodes-todo-shortcuts-seen";
    if (localStorage.getItem(seenKey)) return;
    setShortcutHelpOpen(true);
    localStorage.setItem(seenKey, "true");
  }, [setShortcutHelpOpen, settings.showShortcutHintsOnStart]);

  const shortcutEntries = useMemo(
    () =>
      SHORTCUT_ACTIONS.map(([action, description]) => ({
        action,
        description,
        key: settings.shortcutBindings[action],
      })),
    [settings.shortcutBindings]
  );

  useEffect(() => {
    const isTypingTarget = (target: EventTarget | null) => {
      const element = target as HTMLElement | null;
      if (!element) return false;
      const tag = element.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        element.isContentEditable ||
        element.closest("[data-ignore-shortcuts='true']") !== null
      );
    };

    const triggerNewTodo = () => {
      const button = document.querySelector<HTMLButtonElement>("[data-add-todo-btn='true']");
      button?.click();
    };

    const focusSearch = () => {
      setCurrentView("search");
      requestAnimationFrame(() => {
        const input = document.querySelector<HTMLInputElement>("[data-search-input='true']");
        input?.focus();
        input?.select();
      });
    };

    const toggleGraphFullscreen = () => {
      window.dispatchEvent(new CustomEvent("nodes:graph:toggle-fullscreen"));
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && shortcutHelpOpen) {
        setShortcutHelpOpen(false);
        return;
      }

      if (isTypingTarget(event.target) && event.key !== "Escape") return;
      if (!settings.enableKeyboardShortcuts) return;

      const bindings = settings.shortcutBindings;

      if (shortcutMatchesEvent(bindings.search, event)) {
        event.preventDefault();
        focusSearch();
        return;
      }

      if (shortcutMatchesEvent(bindings.newTask, event)) {
        if (currentView === "todos" && selectedGroupId) {
          event.preventDefault();
          triggerNewTodo();
        }
        return;
      }

      if (shortcutMatchesEvent(bindings.graph, event)) {
        event.preventDefault();
        setCurrentView("graph");
        return;
      }

      if (shortcutMatchesEvent(bindings.todos, event)) {
        event.preventDefault();
        setCurrentView("todos");
        return;
      }

      if (shortcutMatchesEvent(bindings.connections, event)) {
        event.preventDefault();
        setCurrentView("connections");
        return;
      }

      if (shortcutMatchesEvent(bindings.planner, event)) {
        event.preventDefault();
        setCurrentView("planner");
        return;
      }

      if (shortcutMatchesEvent(bindings.settings, event)) {
        event.preventDefault();
        setCurrentView("settings");
        return;
      }

      if (shortcutMatchesEvent(bindings.fullscreenGraph, event)) {
        if (currentView === "graph") {
          event.preventDefault();
          toggleGraphFullscreen();
        }
        return;
      }

      if (shortcutMatchesEvent(bindings.help, event)) {
        event.preventDefault();
        setShortcutHelpOpen(!shortcutHelpOpen);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    currentView,
    selectedGroupId,
    setCurrentView,
    setShortcutHelpOpen,
    settings.enableKeyboardShortcuts,
    settings.shortcutBindings,
    shortcutHelpOpen,
  ]);

  if (syncEnabled && !authReady) {
    return (
      <div className="h-screen flex items-center justify-center">
        <div className="flex flex-col items-center gap-4 animate-pulse-soft">
          <div className="w-12 h-12 rounded-2xl bg-indigo-500/20 flex items-center justify-center">
            <div className="w-6 h-6 rounded-lg bg-indigo-500 animate-check-bounce" />
          </div>
          <p className="text-sm text-slate-500 dark:text-slate-400 font-medium">
            Connecting to live sync...
          </p>
        </div>
      </div>
    );
  }

  if (syncEnabled && !session) {
    return (
      <Suspense
        fallback={
          <div className="h-screen flex items-center justify-center">
            <div className="flex flex-col items-center gap-4 animate-pulse-soft">
              <div className="w-12 h-12 rounded-2xl bg-indigo-500/20 flex items-center justify-center">
                <div className="w-6 h-6 rounded-lg bg-indigo-500 animate-check-bounce" />
              </div>
            </div>
          </div>
        }
      >
        <AuthScreen />
      </Suspense>
    );
  }

  if (passcodeLocked) {
    return <PasscodeLockScreen />;
  }

  if (loading) {
    return (
      <div className="h-screen flex items-center justify-center">
        <div className="flex flex-col items-center gap-4 animate-pulse-soft">
          <div className="w-12 h-12 rounded-2xl bg-indigo-500/20 flex items-center justify-center">
            <div className="w-6 h-6 rounded-lg bg-indigo-500 animate-check-bounce" />
          </div>
          <p className="text-sm text-slate-500 dark:text-slate-400 font-medium">
            Deciphering your nodes…
          </p>
        </div>
      </div>
    );
  }

  return (
    <Suspense
      fallback={
        <div className="h-screen flex items-center justify-center">
          <div className="flex flex-col items-center gap-4 animate-pulse-soft">
            <div className="w-12 h-12 rounded-2xl bg-indigo-500/20 flex items-center justify-center">
              <div className="w-6 h-6 rounded-lg bg-indigo-500 animate-check-bounce" />
            </div>
            <p className="text-sm text-slate-500 dark:text-slate-400 font-medium">
              Loading workspace...
            </p>
          </div>
        </div>
      }
    >
      <div className="h-screen flex overflow-hidden relative">
      {/* Mobile sidebar overlay. z-[200] is intentionally far above anything
          content views use internally (GraphView alone goes up to z-95 for
          its own overlays, plus a z-[250] boundary-glow effect) — z-30 here
          used to lose to those on mobile, so opening the drawer didn't
          actually block touches to whatever view was open behind it. */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 bg-black/40 z-[200] lg:hidden animate-fade-in"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Desktop edge toggle */}
      <button
        onClick={() => setSidebarOpen(!sidebarOpen)}
        className={`hidden lg:flex fixed top-1/2 -translate-y-1/2 z-40 w-8 h-12 items-center justify-center
          rounded-r-xl border border-slate-200 dark:border-slate-700
          bg-white/90 dark:bg-slate-900/90 backdrop-blur-sm
          text-slate-600 dark:text-slate-300
          hover:bg-white dark:hover:bg-slate-800 transition-all duration-300 ${
            sidebarOpen ? "left-[18rem]" : "left-0"
          }`}
        title={sidebarOpen ? "Hide panel" : "Show panel"}
      >
        <Menu size={16} />
      </button>

      {/* Sidebar. z-[201] — one above the mobile overlay backdrop's z-[200],
          so the drawer itself stays visible above its own backdrop. */}
      <aside
        className={`
          fixed lg:static inset-y-0 left-0 z-[201] lg:z-30
          w-72 lg:overflow-hidden
          transform transition-transform duration-300 ease-out
          lg:transform-none lg:transition-[width] lg:duration-300
          ${sidebarOpen ? "translate-x-0 lg:w-72" : "-translate-x-full lg:translate-x-0 lg:w-0"}
        `}
      >
        <div className="h-full w-72">
          <Sidebar />
        </div>
      </aside>

      {/* Main content */}
      <main className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* Mobile header */}
        <div className="lg:hidden flex items-center px-4 py-3 border-b border-slate-200 dark:border-slate-800">
          <button
            onClick={() => setSidebarOpen(true)}
            className="p-2 -ml-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <Menu size={20} />
          </button>
          <button
            onClick={() => setShortcutHelpOpen(true)}
            className="ml-auto p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            title="Keyboard shortcuts"
          >
            <Keyboard size={18} />
          </button>
        </div>

        <div
          className={
            currentView === "graph"
              ? "flex-1 overflow-hidden"
              : "flex-1 overflow-y-auto custom-scrollbar"
          }
        >
          <div
            className={`mx-auto px-4 sm:px-6 lg:px-8 ${
              currentView === "graph"
                ? "max-w-6xl py-4 h-full"
                : currentView === "search"
                ? "max-w-7xl py-5 sm:py-8"
                : currentView === "settings" || currentView === "planner" || currentView === "connections"
                ? "max-w-5xl py-5 sm:py-8"
                : "max-w-3xl py-5 sm:py-8"
            }`}
          >
            {/* The key starts afresh when switching to another view. */}
            <ErrorBoundary key={currentView}>
              {currentView === "todos" && <TodoList />}
              {currentView === "trash" && <TrashView />}
              {currentView === "connections" && <ConnectionView />}
              {currentView === "search" && <SearchView />}
              {currentView === "graph" && <GraphView />}
              {currentView === "planner" && <ReminderView />}
              {currentView === "settings" && <SettingsView />}
            </ErrorBoundary>
          </div>
        </div>
      </main>

      <ReminderAlarmModal
        open={!!activeReminderAlarm}
        title={activeReminderAlarm?.title ?? ""}
        groupName={activeReminderAlarm?.groupName ?? ""}
        reminderAt={activeReminderAlarm?.reminderAt ?? new Date().toISOString()}
        highPriority={activeReminderAlarm?.highPriority ?? false}
        onStop={stopReminderAlarm}
      />

      {shortcutHelpOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4"
          onClick={() => setShortcutHelpOpen(false)}
        >
          <div
            className="max-h-[min(90vh,42rem)] w-full max-w-lg overflow-y-auto rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center gap-3">
              <div className="rounded-2xl bg-indigo-500/10 p-3">
                <Keyboard size={20} className="text-indigo-500" />
              </div>
              <div>
                <h2 className="text-lg font-semibold">Keyboard Shortcuts</h2>
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  Fast actions for everyday navigation.
                </p>
              </div>
            </div>
            <div className="mt-5 space-y-2">
              {shortcutEntries.map(({ action, key, description }) => (
                <div
                  key={action}
                  className="flex items-center justify-between rounded-2xl bg-slate-50 dark:bg-slate-800/70 px-4 py-3"
                >
                  <span className="text-sm text-slate-600 dark:text-slate-300">{description}</span>
                  <kbd className="rounded-lg bg-white dark:bg-slate-900 px-2 py-1 text-xs font-semibold text-slate-500 dark:text-slate-300 shadow-sm">
                    {formatShortcutBinding(key)}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      </div>
    </Suspense>
  );
}

import { Component, type ErrorInfo, type ReactNode } from "react";
import { TriangleAlert } from "lucide-react";

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Takes over the whole window, for when nothing else is left on screen. */
  fullScreen?: boolean;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Shows a message where a crash would otherwise leave a blank screen. It must
 * not depend on anything that can be what crashed: no app context, no lazy
 * chunks.
 */
export default class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("Nodes crashed while drawing the screen.", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { fullScreen } = this.props;
    return (
      <div
        role="alert"
        className={`flex flex-col items-center justify-center px-6 py-16 text-center ${
          fullScreen ? "min-h-screen" : ""
        }`}
      >
        <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-500/10">
          <TriangleAlert size={28} className="text-amber-500" />
        </div>
        <h2 className="text-lg font-semibold text-slate-800 dark:text-slate-100">
          {fullScreen ? "Something went wrong" : "This page ran into a problem"}
        </h2>
        <p className="mt-2 max-w-md text-sm text-slate-500 dark:text-slate-400">
          Your saved tasks are not affected. Reloading usually fixes this
          {fullScreen ? "." : ", and the rest of the app still works."}
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          <button type="button" onClick={() => window.location.reload()} className="btn-primary">
            Reload
          </button>
          <button type="button" onClick={() => this.setState({ error: null })} className="btn-ghost">
            Try again
          </button>
        </div>
        <details className="mt-6 max-w-full text-xs text-slate-400">
          <summary className="cursor-pointer">Technical details</summary>
          <p className="mt-2 max-w-md break-words font-mono">{error.message || error.name}</p>
        </details>
      </div>
    );
  }
}

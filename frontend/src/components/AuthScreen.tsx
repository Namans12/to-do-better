import { useEffect, useState, type FormEvent } from "react";
import toast from "react-hot-toast";
import { useApp } from "../context/useApp";
import { useTheme } from "../context/ThemeContext";
import ProfileButton from "./ProfileButton";
import styles from "./AuthScreen.module.css";

/* Extend Document type for the View Transition API (progressive enhancement). */
type DocWithVT = Document & {
  startViewTransition?: (cb: () => void) => { ready: Promise<void> };
};

export default function AuthScreen() {
  const { signInWithEmail, syncOnline } = useApp();
  const { theme, toggle } = useTheme();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [mounted, setMounted] = useState(false);

  useEffect(() => setMounted(true), []);

  const isDark = theme === "dark";

  /* Moon/sun toggle with a View Transition ripple where supported. */
  const handleThemeToggle = () => {
    const doc = document as DocWithVT;
    if (!doc.startViewTransition) {
      toggle();
      return;
    }
    doc.startViewTransition(() => toggle());
  };

  const handleLogin = async (event: FormEvent) => {
    event.preventDefault();
    const normalizedEmail = email.trim();
    if (!normalizedEmail || !password) return;
    setIsLoading(true);
    try {
      await signInWithEmail(normalizedEmail, password);
      toast.success("Logged in successfully!");
      // No navigation needed: App swaps from AuthScreen to the workspace
      // automatically once the Supabase session arrives.
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to login");
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className={styles.wrapper}>
      {/* ── Moon / Sun theme toggle ── */}
      <label className={styles.moonToggle} aria-label="Toggle theme">
        {mounted && (
          <input type="checkbox" checked={isDark} onChange={handleThemeToggle} />
        )}
        <div />
      </label>

      {/* ── Hero title ── */}
      <div className={styles.titleBlock}>
        <hr className={styles.titleHr} />
        <section className={styles.titleSection}>
          <div className={styles.dot} />
          <div className={styles.dot} />
          <div className={styles.dot} />
          <div className={styles.dot} />
          <h1>
            <strong>Nodes:</strong>
            <span>To-do</span>
          </h1>
        </section>
        <hr className={styles.titleHr} />
      </div>

      {/* ── Login card ── */}
      <div className={styles.cardWrapper}>
        <div className={styles.flipCardFront}>
          <div className={styles.cardTitle}>Log in</div>
          <form className={styles.flipCardForm} onSubmit={handleLogin}>
            <input
              className={styles.flipCardInput}
              name="email"
              placeholder="Email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
            />
            <input
              className={styles.flipCardInput}
              name="password"
              placeholder="Password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />

            <button
              className={styles.flipCardBtn}
              type="submit"
              disabled={isLoading || !syncOnline}
            >
              {isLoading ? "Signing in…" : "Let's go!"}
            </button>

            {!syncOnline && (
              <p className={styles.offlineHint}>
                You are offline. Reconnect once to sign in.
              </p>
            )}
          </form>
        </div>
      </div>

      {/* Bottom-right developer profile button (login screen only). */}
      <ProfileButton />
    </div>
  );
}

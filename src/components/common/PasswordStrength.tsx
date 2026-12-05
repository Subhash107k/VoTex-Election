import { useEffect, useMemo, useState } from "react";

interface PasswordStrengthProps {
  password: string;
}

interface StrengthEvaluation {
  score: number;
  feedback: {
    warning: string;
    suggestions: string[];
  };
}

type ZxcvbnFn = (password: string) => StrengthEvaluation;

let cachedZxcvbn: ZxcvbnFn | null = null;
let zxcvbnLoadPromise: Promise<ZxcvbnFn | null> | null = null;

function loadZxcvbnLazy(): Promise<ZxcvbnFn | null> {
  if (cachedZxcvbn) return Promise.resolve(cachedZxcvbn);
  if (!zxcvbnLoadPromise) {
    zxcvbnLoadPromise = import("zxcvbn")
      .then((mod) => {
        const fn = ((mod as any).default ?? mod) as ZxcvbnFn;
        cachedZxcvbn = fn;
        return fn;
      })
      .catch(() => {
        zxcvbnLoadPromise = null;
        return null;
      });
  }
  return zxcvbnLoadPromise;
}

// Lightweight instant evaluator used until zxcvbn finishes lazy-loading on demand
function evaluateLightweight(password: string): StrengthEvaluation {
  const capped = password.slice(0, 128);
  let score = 0;
  const suggestions: string[] = [];

  if (capped.length >= 8) score += 1;
  if (capped.length >= 12) score += 1;
  const classes = [
    /[a-z]/.test(capped),
    /[A-Z]/.test(capped),
    /\d/.test(capped),
    /[^A-Za-z0-9]/.test(capped),
  ].filter(Boolean).length;
  if (classes >= 3) score += 1;
  if (classes === 4 && capped.length >= 12) score += 1;

  if (capped.length < 12) {
    suggestions.push("Use at least 12 characters with mixed letters, numbers, and symbols.");
  }

  return {
    score: Math.min(4, score),
    feedback: {
      warning: "",
      suggestions,
    },
  };
}

const labels = ["Very weak", "Weak", "Okay", "Strong", "Very strong"];
const barColors = [
  "bg-red-500",
  "bg-orange-500",
  "bg-amber-500",
  "bg-blue-500",
  "bg-emerald-500",
];
const textColors = [
  "text-red-600 dark:text-red-400",
  "text-orange-600 dark:text-orange-400",
  "text-amber-700 dark:text-yellow-400",
  "text-blue-600 dark:text-blue-400",
  "text-emerald-700 dark:text-emerald-400",
];

export default function PasswordStrength({ password }: PasswordStrengthProps) {
  const [zxcvbnFn, setZxcvbnFn] = useState<ZxcvbnFn | null>(() => cachedZxcvbn);

  // Dynamically load zxcvbn (~820 KB dictionary) ONLY after the user types a password
  useEffect(() => {
    if (!password || zxcvbnFn) return;
    let active = true;
    void loadZxcvbnLazy().then((fn) => {
      if (active && fn) {
        setZxcvbnFn(() => fn);
      }
    });
    return () => {
      active = false;
    };
  }, [password, zxcvbnFn]);

  const evaluation = useMemo(() => {
    if (!password) return null;
    const capped = password.slice(0, 128);
    if (zxcvbnFn) {
      return zxcvbnFn(capped);
    }
    return evaluateLightweight(capped);
  }, [password, zxcvbnFn]);

  if (!evaluation) return null;

  const score = Math.max(0, Math.min(4, evaluation.score));

  return (
    <div
      className="mt-1 rounded-lg border border-slate-200 bg-slate-50 p-2 text-left text-[10px] dark:border-slate-800 dark:bg-slate-950"
      aria-live="polite"
    >
      <div className="flex items-center justify-between font-semibold">
        <span className="text-slate-600 dark:text-slate-400">Password strength</span>
        <span className={`${textColors[score]} font-bold`}>
          {labels[score]}
        </span>
      </div>

      <div
        role="progressbar"
        aria-label="Password strength"
        aria-valuemin={0}
        aria-valuemax={4}
        aria-valuenow={score}
        aria-valuetext={labels[score]}
        className="mt-1 flex h-1.5 gap-1"
      >
        {[0, 1, 2, 3, 4].map((index) => (
          <div
            key={index}
            className={`h-full flex-1 rounded-full transition-all duration-300 ${
              index <= score ? barColors[score] : "bg-slate-200 dark:bg-slate-800"
            }`}
          />
        ))}
      </div>

      {(evaluation.feedback.warning ||
        evaluation.feedback.suggestions?.length > 0) && (
        <div className="mt-2 space-y-1 border-t border-slate-200 pt-2 leading-relaxed text-slate-600 dark:border-slate-800 dark:text-slate-400">
          {evaluation.feedback.warning && (
            <p className="font-semibold text-amber-700 dark:text-amber-400">
              Warning: {evaluation.feedback.warning}
            </p>
          )}
          {evaluation.feedback.suggestions?.map((suggestion) => (
            <p key={suggestion}>{suggestion}</p>
          ))}
        </div>
      )}
    </div>
  );
}

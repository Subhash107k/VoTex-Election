import React, { useEffect, useState } from "react";
import {
  Users,
  ShieldCheck,
  Vote,
  Activity,
  TrendingUp,
} from "lucide-react";
import { fetchWithCache } from "../../utils/apiCache";

interface StatsData {
  registeredVoters: number;
  verifiedVoters: number;
  activeElections: number;
  totalCandidates: number;
  totalVotesCast: number;
  turnoutPercentage: number;
}

export default function DashboardStatsCards({
  token,
  user,
}: {
  token: string;
  user?: any;
}) {
  const [stats, setStats] = useState<StatsData>({
    registeredVoters: 0,
    verifiedVoters: 0,
    activeElections: 0,
    totalCandidates: 0,
    totalVotesCast: 0,
    turnoutPercentage: 0,
  });
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    const fetchPublicStats = async () => {
      try {
        const data = await fetchWithCache<any>(
          "/api/public/stats",
          { signal: controller.signal },
          30_000,
        );
        if (!controller.signal.aborted && data) {
          setStats({
            registeredVoters: Number(data.totalUsers ?? data.registeredVoters ?? 0),
            verifiedVoters: Number(data.verifiedUsers ?? data.verifiedVoters ?? 0),
            activeElections: Number(data.activeElections ?? data.electionsConducted ?? 0),
            totalCandidates: Number(data.totalCandidates ?? data.candidates ?? 0),
            totalVotesCast: Number(data.totalVotesCast ?? data.totalVotes ?? data.votesCast ?? 0),
            turnoutPercentage: Math.min(100, Math.max(0, Number(data.turnoutPercentage ?? 0))),
          });
        }
      } catch {
        // Leave zeroed stats on transient error without injecting fake numbers
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };

    void fetchPublicStats();
    return () => {
      controller.abort();
    };
  }, []);

  const statItems = [
    {
      id: "voters",
      title: "Registered Citizens",
      value: stats.registeredVoters.toLocaleString(),
      subtext: `${stats.verifiedVoters.toLocaleString()} Biometric Verified`,
      icon: Users,
      badge: "National Roll",
      color: "from-blue-600 via-indigo-600 to-blue-500",
      textColor: "text-blue-400",
      borderColor: "border-blue-500/30 hover:border-blue-500/60",
      bgGlow: "bg-blue-500/10",
      progress: 95,
    },
    {
      id: "elections",
      title: "Active Elections",
      value: `${stats.activeElections} Open`,
      subtext: `${stats.totalCandidates} Candidates contesting`,
      icon: Activity,
      badge: "Polling Live",
      color: "from-emerald-500 via-teal-500 to-emerald-400",
      textColor: "text-emerald-400",
      borderColor: "border-emerald-500/30 hover:border-emerald-500/60",
      bgGlow: "bg-emerald-500/10",
      progress: 100,
    },
    {
      id: "turnout",
      title: "National Voter Turnout",
      value: `${stats.turnoutPercentage}%`,
      subtext: `${stats.totalVotesCast.toLocaleString()} Sealed Ballots Cast`,
      icon: Vote,
      badge: "Encrypted Log",
      color: "from-purple-600 via-violet-600 to-indigo-500",
      textColor: "text-purple-400",
      borderColor: "border-purple-500/30 hover:border-purple-500/60",
      bgGlow: "bg-purple-500/10",
      progress: Math.round(stats.turnoutPercentage),
    },
    {
      id: "security",
      title: "Identity Verification",
      value: user?.isVerified ? "100% Verified" : "Pending",
      subtext: "256-Bit SHA-256 Biometric Vault",
      icon: ShieldCheck,
      badge: "ISO 27001",
      color: "from-amber-500 via-orange-500 to-amber-400",
      textColor: "text-amber-400",
      borderColor: "border-amber-500/30 hover:border-amber-500/60",
      bgGlow: "bg-amber-500/10",
      progress: user?.isVerified ? 100 : 60,
    },
  ];

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      {statItems.map((item) => {
        const IconComponent = item.icon;
        return (
          <div
            key={item.id}
            className={`relative overflow-hidden rounded-3xl border ${item.borderColor} bg-slate-900/90 p-5 shadow-xl backdrop-blur-xl transition-all duration-300 hover:-translate-y-1 hover:shadow-2xl group`}
          >
            {/* Background Radial Glow */}
            <div className={`absolute -right-8 -top-8 h-32 w-32 rounded-full ${item.bgGlow} blur-2xl transition-all group-hover:scale-125`} />

            <div className="relative z-10 flex items-start justify-between">
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                    {item.title}
                  </span>
                  <span className={`rounded-full border border-slate-800 bg-slate-950/80 px-2 py-0.5 text-[9px] font-bold ${item.textColor}`}>
                    {item.badge}
                  </span>
                </div>

                <h3 className="mt-2 text-2xl sm:text-3xl font-black tracking-tight text-white">
                  {loading ? (
                    <span className="inline-block h-8 w-24 animate-pulse rounded-xl bg-slate-800" />
                  ) : (
                    item.value
                  )}
                </h3>
              </div>

              <div
                className={`flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br ${item.color} text-white shadow-lg shadow-slate-950/40 transition-transform duration-300 group-hover:rotate-6 group-hover:scale-110 shrink-0`}
              >
                <IconComponent className="h-6 w-6" />
              </div>
            </div>

            {/* Progress Bar Gauge */}
            <div className="relative z-10 mt-4">
              <div className="flex items-center justify-between text-xs font-semibold text-slate-400 mb-1.5">
                <span className="flex items-center gap-1 text-[11px] truncate">
                  <TrendingUp className={`h-3.5 w-3.5 ${item.textColor} shrink-0`} />
                  <span className="truncate">{item.subtext}</span>
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                <div
                  className={`h-full rounded-full bg-gradient-to-r ${item.color} transition-all duration-500`}
                  style={{ width: `${item.progress}%` }}
                />
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

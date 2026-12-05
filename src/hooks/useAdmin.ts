import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AuditLog,
  Candidate,
  DashboardStats,
  Election,
  Faq,
  NewsletterSubscriber,
  Notification,
  PoliticalParty,
  User,
} from "../types.js";
import { useRealTimeSync } from "./useRealTimeSync.js";

export type AdminTab =
  | "dashboard"
  | "elections"
  | "candidates"
  | "voters"
  | "parties"
  | "votes"
  | "reports"
  | "notifications"
  | "newsletter"
  | "admin-passwords"
  | "analytics";

interface UseAdminOptions {
  token: string;
}

interface ElectionFormValues {
  id?: string;
  title: string;
  description: string;
  type: string;
  startDate: string;
  endDate: string;
  maxVotes: number;
}

interface CandidateFormValues {
  id?: string;
  name: string;
  fullName: string;
  party: string;
  biography: string;
  electionId: string;
}

interface UseAdminResult {
  stats: DashboardStats | null;
  elections: Election[];
  candidates: Candidate[];
  notifications: Notification[];
  newsletterSubscribers: NewsletterSubscriber[];
  auditLogs: AuditLog[];
  voters: User[];
  loading: boolean;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: React.Dispatch<React.SetStateAction<boolean>>;
  activeTab: AdminTab;
  setActiveTab: React.Dispatch<React.SetStateAction<AdminTab>>;
  searchQuery: string;
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>;
  smtpForm: {
    smtpHost: string;
    smtpPort: number;
    smtpUser: string;
    smtpPass: string;
  };
  setSmtpForm: React.Dispatch<
    React.SetStateAction<{
      smtpHost: string;
      smtpPort: number;
      smtpUser: string;
      smtpPass: string;
    }>
  >;
  twilioForm: { twilioSid: string; twilioToken: string; twilioFrom: string };
  setTwilioForm: React.Dispatch<
    React.SetStateAction<{
      twilioSid: string;
      twilioToken: string;
      twilioFrom: string;
    }>
  >;
  successMsg: string;
  errorMsg: string;
  fetchData: () => Promise<void>;
  handleCreateOrUpdateElection: (payload: ElectionFormValues) => Promise<void>;
  handleDeleteElection: (id: string) => Promise<void>;
  handleToggleElectionStatus: (
    election: Election,
    nextStatus: "Draft" | "Active" | "Closed" | "Published",
  ) => Promise<void>;
  handleCreateOrUpdateCandidate: (
    payload: CandidateFormValues,
  ) => Promise<void>;
  handleDeleteCandidate: (id: string) => Promise<void>;
  handleVerifyCandidate: (
    candidateId: string,
    status: "Verified" | "Rejected" | "Withdrawn" | "Pending",
  ) => Promise<void>;
  handlePublishAnnouncement: (payload: {
    title: string;
    message: string;
    type: "info" | "success" | "warning" | "alert";
  }) => Promise<void>;
  handleUpdateNewsletterStatus: (
    subscriberId: string,
    status: "Active" | "Inactive" | "Pending",
  ) => Promise<void>;
  handleDeleteNewsletterSubscriber: (subscriberId: string) => Promise<void>;
  handleUpdateVoterStatus: (
    voterId: string,
    payload: {
      isApproved?: boolean;
      isVerified?: boolean;
      isSuspended?: boolean;
      accountStatus?: string;
      rejectionReason?: string;
      requestedChangesFields?: string[];
    },
  ) => Promise<void>;
  handleDeleteVoter: (voterId: string) => Promise<void>;
  handleSaveSystemConfig: (payload: {
    smtpHost: string;
    smtpPort: number;
    smtpUser: string;
    smtpPass: string;
    twilioSid: string;
    twilioToken: string;
    twilioFrom: string;
  }) => Promise<void>;
  handleChangeAdminPassword: (
    adminId: string,
    newPassword: string,
  ) => Promise<void>;
  parties: PoliticalParty[];
  faqs: Faq[];
  team: User[];
}

function normalizeElectionDate(value: string, fallback?: string) {
  const candidate = value?.trim() || fallback || new Date().toISOString();
  const parsed = new Date(candidate);
  return Number.isNaN(parsed.getTime())
    ? new Date(fallback || Date.now()).toISOString()
    : parsed.toISOString();
}

export function useAdmin({ token }: UseAdminOptions): UseAdminResult {
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [elections, setElections] = useState<Election[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [voters, setVoters] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [activeTab, setActiveTab] = useState<AdminTab>("dashboard");
  const [searchQuery, setSearchQuery] = useState("");
  const [smtpForm, setSmtpForm] = useState({
    smtpHost: "",
    smtpPort: 587,
    smtpUser: "",
    smtpPass: "",
  });
  const [twilioForm, setTwilioForm] = useState({
    twilioSid: "",
    twilioToken: "",
    twilioFrom: "",
  });
  const [successMsg, setSuccessMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [parties, setParties] = useState<PoliticalParty[]>([]);
  const [faqs, setFaqs] = useState<Faq[]>([]);
  const [team, setTeam] = useState<User[]>([]);
  const [newsletterSubscribers, setNewsletterSubscribers] = useState<
    NewsletterSubscriber[]
  >([]);

  const triggerToast = useCallback((message: string, isError = false) => {
    if (isError) {
      setErrorMsg(message);
      window.setTimeout(() => setErrorMsg(""), 4000);
    } else {
      setSuccessMsg(message);
      window.setTimeout(() => setSuccessMsg(""), 4000);
    }
  }, []);

  const hasLoadedOnceRef = useRef(false);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const tabAbortRef = useRef<AbortController | null>(null);
  const socketDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadedTabsRef = useRef<Set<string>>(new Set());

  const fetchTabResources = useCallback(
    async (tab: AdminTab, force = false) => {
      if (!token) return;
      const needed: Array<"candidates" | "newsletter" | "parties" | "audit" | "config" | "faqs"> = [];
      if (tab === "candidates" || tab === "parties") {
        if (force || !loadedTabsRef.current.has("candidates")) needed.push("candidates");
      }
      if (tab === "parties") {
        if (force || !loadedTabsRef.current.has("parties")) needed.push("parties");
      }
      if (tab === "newsletter") {
        if (force || !loadedTabsRef.current.has("newsletter")) needed.push("newsletter");
      }
      if (tab === "reports" || tab === "analytics") {
        if (force || !loadedTabsRef.current.has("audit")) needed.push("audit");
      }

      if (needed.length === 0) return;

      tabAbortRef.current?.abort();
      const controller = new AbortController();
      tabAbortRef.current = controller;

      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };
      const reqInit = { headers, signal: controller.signal };

      const okJson = async (settled: PromiseSettledResult<Response> | undefined) => {
        if (!settled || settled.status !== "fulfilled" || !settled.value.ok) return null;
        return settled.value.json().catch(() => null);
      };

      try {
        const requests = needed.map((key) => {
          if (key === "candidates") return fetch("/api/candidates?includePending=true", reqInit);
          if (key === "parties") return fetch("/api/parties", reqInit);
          if (key === "newsletter") return fetch("/api/admin/newsletter", reqInit);
          if (key === "audit") return fetch("/api/audit-logs", reqInit);
          if (key === "config") return fetch("/api/system/config", reqInit);
          return fetch("/api/faqs", reqInit);
        });

        const results = await Promise.allSettled(requests);
        if (controller.signal.aborted) return;

        for (let i = 0; i < needed.length; i++) {
          const key = needed[i];
          const data = await okJson(results[i]);
          if (!data) continue;
          loadedTabsRef.current.add(key);
          if (key === "candidates") setCandidates(data.candidates || []);
          else if (key === "parties") setParties(data.parties || []);
          else if (key === "newsletter") setNewsletterSubscribers(data.subscribers || []);
          else if (key === "audit") setAuditLogs(data.logs || []);
          else if (key === "faqs") setFaqs(data.faqs || []);
          else if (key === "config" && data.config) {
            setSmtpForm({
              smtpHost: data.config.smtpHost || "",
              smtpPort: data.config.smtpPort || 587,
              smtpUser: data.config.smtpUser || "",
              smtpPass: "",
            });
            setTwilioForm({
              twilioSid: data.config.twilioSid || "",
              twilioToken: "",
              twilioFrom: data.config.twilioFrom || "",
            });
          }
        }
      } catch (error) {
        if ((error as any)?.name !== "AbortError") {
          console.error(error);
        }
      }
    },
    [token],
  );

  const fetchData = useCallback(async () => {
    if (!token) return;
    fetchAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;

    if (!hasLoadedOnceRef.current) {
      setLoading(true);
    }
    try {
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };
      const reqInit = { headers, signal: controller.signal };

      // Load ONLY the 5 core dashboard endpoints upfront (instead of 11 simultaneous fetches)
      const [statsRes, electRes, notifRes, votersRes, teamRes] =
        await Promise.allSettled([
          fetch("/api/dashboard/stats", reqInit),
          fetch("/api/elections", reqInit),
          fetch("/api/notifications", reqInit),
          fetch("/api/voters", reqInit),
          fetch("/api/admin/team", reqInit),
        ]);

      if (controller.signal.aborted) return;

      const okJson = async (settled: PromiseSettledResult<Response>) => {
        if (settled.status !== "fulfilled" || !settled.value.ok) return null;
        return settled.value.json().catch(() => null);
      };

      const statsData = await okJson(statsRes);
      if (statsData) {
        setStats(statsData);
        setAuditLogs(statsData.recentLogs || []);
      }
      const electData = await okJson(electRes);
      if (electData) setElections(electData.elections || []);
      const notifData = await okJson(notifRes);
      if (notifData) setNotifications(notifData.notifications || []);
      const votersData = await okJson(votersRes);
      if (votersData) setVoters(votersData.voters || []);
      const teamData = await okJson(teamRes);
      if (teamData) setTeam(teamData.team || []);

      // Also refresh any already-visited secondary tab resources in parallel
      const visitedTabs = Array.from(loadedTabsRef.current);
      if (visitedTabs.length > 0) {
        const extraReqs = visitedTabs.map((key) => {
          if (key === "candidates") return fetch("/api/candidates?includePending=true", reqInit);
          if (key === "parties") return fetch("/api/parties", reqInit);
          if (key === "newsletter") return fetch("/api/admin/newsletter", reqInit);
          if (key === "audit") return fetch("/api/audit-logs", reqInit);
          if (key === "config") return fetch("/api/system/config", reqInit);
          return fetch("/api/faqs", reqInit);
        });
        const extraResults = await Promise.allSettled(extraReqs);
        if (!controller.signal.aborted) {
          for (let i = 0; i < visitedTabs.length; i++) {
            const key = visitedTabs[i];
            const data = await okJson(extraResults[i]);
            if (!data) continue;
            if (key === "candidates") setCandidates(data.candidates || []);
            else if (key === "parties") setParties(data.parties || []);
            else if (key === "newsletter") setNewsletterSubscribers(data.subscribers || []);
            else if (key === "audit") setAuditLogs(data.logs || []);
            else if (key === "faqs") setFaqs(data.faqs || []);
          }
        }
      }

      hasLoadedOnceRef.current = true;
    } catch (error) {
      if ((error as any)?.name !== "AbortError") {
        console.error(error);
        triggerToast("Failed to synchronize admin dashboard records.", true);
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [token, triggerToast]);

  useEffect(() => {
    void fetchData();
    return () => {
      fetchAbortRef.current?.abort();
      tabAbortRef.current?.abort();
      if (socketDebounceRef.current) clearTimeout(socketDebounceRef.current);
    };
  }, [fetchData]);

  // Lazily fetch tab-specific resources only when the admin visits that tab
  useEffect(() => {
    void fetchTabResources(activeTab);
  }, [activeTab, fetchTabResources]);

  // Debounced real-time sync (prevents 11-request storms during high vote throughput)
  const debouncedSocketRefresh = useCallback(() => {
    if (socketDebounceRef.current) clearTimeout(socketDebounceRef.current);
    socketDebounceRef.current = setTimeout(() => {
      void fetchData();
    }, 1500);
  }, [fetchData]);

  useRealTimeSync({ onRefresh: debouncedSocketRefresh, token });

  const handleCreateOrUpdateElection = useCallback(
    async (payload: ElectionFormValues) => {
      try {
        const headers = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        };
        const url = payload.id
          ? `/api/elections/${payload.id}`
          : "/api/elections";
        const method = payload.id ? "PUT" : "POST";

        const bodyData = {
          ...payload,
          startDate: normalizeElectionDate(
            payload.startDate,
            new Date().toISOString(),
          ),
          endDate: normalizeElectionDate(
            payload.endDate,
            new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
          ),
        };

        const res = await fetch(url, {
          method,
          headers,
          body: JSON.stringify(bodyData),
        });
        if (!res.ok) {
          const err = await res.json();
          throw new Error(err.error || "Election update failed");
        }
        triggerToast(
          payload.id
            ? "Election updated successfully."
            : "Election created successfully.",
        );
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error ? error.message : "Election update failed.",
          true,
        );
      }
    },
    [fetchData, token, triggerToast],
  );

  const handleDeleteElection = useCallback(
    async (id: string) => {
      try {
        const headers = { Authorization: `Bearer ${token}` };
        const res = await fetch(`/api/elections/${id}`, {
          method: "DELETE",
          headers,
        });
        if (!res.ok) throw new Error("Deletion failed");
        triggerToast("Election deleted successfully.");
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error ? error.message : "Deletion failed.",
          true,
        );
      }
    },
    [fetchData, token, triggerToast],
  );

  const handleToggleElectionStatus = useCallback(
    async (
      election: Election,
      nextStatus: "Draft" | "Active" | "Closed" | "Published",
    ) => {
      try {
        const headers = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        };
        const res = await fetch(`/api/elections/${election.id}`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ status: nextStatus }),
        });
        if (!res.ok) throw new Error("Status update failed");
        triggerToast(`Election updated to ${nextStatus}.`);
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error ? error.message : "Status update failed.",
          true,
        );
      }
    },
    [fetchData, token, triggerToast],
  );

  const handleCreateOrUpdateCandidate = useCallback(
    async (payload: CandidateFormValues) => {
      try {
        const headers = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        };
        const url = payload.id
          ? `/api/candidates/${payload.id}`
          : "/api/candidates";
        const method = payload.id ? "PUT" : "POST";
        const res = await fetch(url, {
          method,
          headers,
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const err = await res.json();
          throw new Error(err.error || "Candidate update failed");
        }
        triggerToast(
          payload.id
            ? "Candidate updated successfully."
            : "Candidate created successfully.",
        );
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error ? error.message : "Candidate update failed.",
          true,
        );
      }
    },
    [fetchData, token, triggerToast],
  );

  const handleDeleteCandidate = useCallback(
    async (id: string) => {
      try {
        const headers = { Authorization: `Bearer ${token}` };
        const res = await fetch(`/api/candidates/${id}`, {
          method: "DELETE",
          headers,
        });
        if (!res.ok) throw new Error("Candidate delete failed");
        triggerToast("Candidate deleted successfully.");
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error ? error.message : "Candidate delete failed.",
          true,
        );
      }
    },
    [fetchData, token, triggerToast],
  );

  const handleVerifyCandidate = useCallback(
    async (
      candidateId: string,
      status: "Verified" | "Rejected" | "Withdrawn" | "Pending",
      rejectionReason?: string,
    ) => {
      try {
        const headers = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        };
        const res = await fetch(
          `/api/candidates/${encodeURIComponent(candidateId)}/verify`,
          {
            method: "PUT",
            headers,
            body: JSON.stringify({
              status,
              rejectionReason: rejectionReason?.trim() || "",
            }),
          },
        );
        if (!res.ok) throw new Error("Verification update failed");
        triggerToast(`Candidate marked as ${status}.`);
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error
            ? error.message
            : "Verification update failed.",
          true,
        );
      }
    },
    [fetchData, token, triggerToast],
  );

  const handlePublishAnnouncement = useCallback(
    async (payload: {
      title: string;
      message: string;
      type: "info" | "success" | "warning" | "alert";
    }) => {
      try {
        const headers = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        };
        const res = await fetch("/api/notifications", {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error("Announcement dispatch failed");
        triggerToast("Announcement published.");
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error
            ? error.message
            : "Announcement dispatch failed.",
          true,
        );
      }
    },
    [fetchData, token, triggerToast],
  );

  const handleUpdateNewsletterStatus = useCallback(
    async (subscriberId: string, status: "Active" | "Inactive" | "Pending") => {
      try {
        const headers = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        };
        const res = await fetch(
          `/api/admin/newsletter/${subscriberId}/status`,
          {
            method: "PATCH",
            headers,
            body: JSON.stringify({ status }),
          },
        );
        if (!res.ok) throw new Error("Unable to update newsletter status");
        triggerToast(`Newsletter subscriber marked as ${status}.`);
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error
            ? error.message
            : "Unable to update newsletter status.",
          true,
        );
      }
    },
    [fetchData, token, triggerToast],
  );

  const handleDeleteNewsletterSubscriber = useCallback(
    async (subscriberId: string) => {
      try {
        const headers = { Authorization: `Bearer ${token}` };
        const res = await fetch(`/api/admin/newsletter/${subscriberId}`, {
          method: "DELETE",
          headers,
        });
        if (!res.ok) throw new Error("Unable to delete subscriber");
        triggerToast("Newsletter subscriber removed.");
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error
            ? error.message
            : "Unable to delete subscriber.",
          true,
        );
      }
    },
    [fetchData, token, triggerToast],
  );

  const handleUpdateVoterStatus = useCallback(
    async (
      voterId: string,
      payload: {
        isApproved?: boolean;
        isVerified?: boolean;
        isSuspended?: boolean;
        accountStatus?: string;
        rejectionReason?: string;
        requestedChangesFields?: string[];
      },
    ) => {
      try {
        const headers = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        };
        const res = await fetch(`/api/voters/${voterId}`, {
          method: "PUT",
          headers,
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const err = await res.json();
          throw new Error(err.error || "Unable to update voter status");
        }
        triggerToast("Voter status updated.");
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error
            ? error.message
            : "Unable to update voter status.",
          true,
        );
      }
    },
    [fetchData, token, triggerToast],
  );

  const handleDeleteVoter = useCallback(
    async (voterId: string) => {
      try {
        const headers = { Authorization: `Bearer ${token}` };
        const res = await fetch(`/api/voters/${voterId}`, {
          method: "DELETE",
          headers,
        });
        if (!res.ok) {
          const err = await res.json();
          throw new Error(err.error || "Unable to delete voter account");
        }
        triggerToast("Voter account permanently deleted.");
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error
            ? error.message
            : "Unable to delete voter account.",
          true,
        );
      }
    },
    [fetchData, token, triggerToast],
  );

  const handleSaveSystemConfig = useCallback(
    async (payload: {
      smtpHost: string;
      smtpPort: number;
      smtpUser: string;
      smtpPass: string;
      twilioSid: string;
      twilioToken: string;
      twilioFrom: string;
    }) => {
      try {
        const headers = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        };
        const res = await fetch("/api/system/config", {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const err = await res.json();
          throw new Error(err.error || "Unable to save configuration");
        }
        triggerToast("System configuration saved.");
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error
            ? error.message
            : "Unable to save configuration.",
          true,
        );
      }
    },
    [fetchData, token, triggerToast],
  );

  const handleChangeAdminPassword = useCallback(
    async (adminId: string, newPassword: string) => {
      try {
        const headers = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        };
        const res = await fetch(`/api/admin/team/${adminId}`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ password: newPassword }),
        });
        if (!res.ok) {
          const err = await res.json();
          throw new Error(err.error || "Failed to change admin password");
        }
        triggerToast("Admin password updated successfully.");
        await fetchData();
      } catch (error) {
        triggerToast(
          error instanceof Error
            ? error.message
            : "Failed to change admin password.",
          true,
        );
        throw error;
      }
    },
    [fetchData, token, triggerToast],
  );

  return useMemo(
    () => ({
      stats,
      elections,
      candidates,
      notifications,
      newsletterSubscribers,
      auditLogs,
      voters,
      loading,
      sidebarCollapsed,
      setSidebarCollapsed,
      activeTab,
      setActiveTab,
      searchQuery,
      setSearchQuery,
      smtpForm,
      setSmtpForm,
      twilioForm,
      setTwilioForm,
      successMsg,
      errorMsg,
      fetchData,
      handleCreateOrUpdateElection,
      handleDeleteElection,
      handleToggleElectionStatus,
      handleCreateOrUpdateCandidate,
      handleDeleteCandidate,
      handleVerifyCandidate,
      handlePublishAnnouncement,
      handleUpdateNewsletterStatus,
      handleDeleteNewsletterSubscriber,
      handleUpdateVoterStatus,
      handleDeleteVoter,
      handleSaveSystemConfig,
      handleChangeAdminPassword,
      parties,
      faqs,
      team,
    }),
    [
      stats,
      elections,
      candidates,
      notifications,
      newsletterSubscribers,
      auditLogs,
      voters,
      loading,
      sidebarCollapsed,
      activeTab,
      searchQuery,
      smtpForm,
      twilioForm,
      successMsg,
      errorMsg,
      fetchData,
      handleCreateOrUpdateElection,
      handleDeleteElection,
      handleToggleElectionStatus,
      handleCreateOrUpdateCandidate,
      handleDeleteCandidate,
      handleVerifyCandidate,
      handlePublishAnnouncement,
      handleUpdateNewsletterStatus,
      handleDeleteNewsletterSubscriber,
      handleUpdateVoterStatus,
      handleDeleteVoter,
      handleSaveSystemConfig,
      handleChangeAdminPassword,
      parties,
      faqs,
      team,
    ],
  );
}

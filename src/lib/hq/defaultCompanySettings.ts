// src/lib/hq/defaultCompanySettings.ts
import {
  DEFAULT_APPROVAL_POLICIES,
  DEFAULT_APPROVAL_TEMPLATES,
  DEFAULT_DOC_FOLDERS,
  DEFAULT_RETIREE_DOC_SETTINGS,
  DEFAULT_WORK_CONDITION_RULES,
  DEFAULT_WORK_FORM_POLICIES,
} from "./defaultApprovalPolicies";
import {
  DEFAULT_ANNUAL_LEAVE_SETTINGS,
  DEFAULT_CUSTOM_LEAVES,
} from "./defaultLeaveSettings";
import { DEFAULT_INTEGRATION_SETTINGS } from "./defaultIntegrationSettings";
import { DEFAULT_PAYROLL_SETTINGS } from "./defaultPayrollSettings";
import { DEFAULT_PERMISSION_SETTINGS } from "./defaultPermissionSettings";
import { DEFAULT_SECURITY_SETTINGS } from "./defaultSecuritySettings";
import {
  DEFAULT_OVERTIME_COMP_SETTINGS,
  DEFAULT_WORKPLACES,
  DEFAULT_WORKPLACE_IPS,
  DEFAULT_WORK_RULES,
} from "./defaultWorkRules";
import type {
  HqCompanySettings,
  HqEmpNoPolicy,
  HqEnabledModules,
  HqHolidayItem,
  HqOrgChartNode,
} from "./types";

export const DEFAULT_PRIMARY_ENABLED_MODULES: Required<HqEnabledModules> = {
  publishing: true,
  editorial: true,
  analytics: true,
  contest_db: true,
};

export const DEFAULT_EXTERNAL_ENABLED_MODULES: Required<HqEnabledModules> = {
  publishing: false,
  editorial: false,
  analytics: false,
  contest_db: false,
};

export function buildExternalOrgChartNodes(
  companyName: string
): HqOrgChartNode[] {
  return [
    {
      id: "org-root-company",
      name: companyName || "기업 본사",
      parent_id: null,
      is_hidden: true,
      order: 1,
    },
    {
      id: "org-retired",
      name: "퇴직",
      parent_id: null,
      is_hidden: true,
      order: 2,
    },
    {
      id: "org-ceo",
      name: "대표",
      parent_id: null,
      is_hidden: false,
      order: 3,
    },
    {
      id: "org-mgmt",
      name: "경영지원팀",
      parent_id: "org-ceo",
      is_hidden: false,
      order: 4,
    },
    {
      id: "org-sales",
      name: "영업 · 마케팅팀",
      parent_id: "org-ceo",
      is_hidden: false,
      order: 5,
    },
    {
      id: "org-plan",
      name: "기획 · 운영팀",
      parent_id: "org-ceo",
      is_hidden: false,
      order: 6,
    },
    {
      id: "org-tech",
      name: "개발 · 디자인팀",
      parent_id: "org-ceo",
      is_hidden: false,
      order: 7,
    },
  ];
}

export const DEFAULT_ORG_CHART_NODES: HqOrgChartNode[] = [
  {
    id: "org-root-company",
    name: "(주)천종현수학연구소",
    parent_id: null,
    is_hidden: true,
    order: 1,
  },
  {
    id: "org-retired",
    name: "퇴직",
    parent_id: null,
    is_hidden: true,
    order: 2,
  },
  {
    id: "org-ceo",
    name: "대표",
    parent_id: null,
    is_hidden: false,
    order: 3,
  },
  {
    id: "org-writing",
    name: "집필팀",
    parent_id: "org-ceo",
    is_hidden: false,
    order: 4,
  },
  {
    id: "org-sales",
    name: "영업팀",
    parent_id: "org-ceo",
    is_hidden: false,
    order: 5,
  },
  {
    id: "org-mgmt",
    name: "관리팀",
    parent_id: "org-ceo",
    is_hidden: false,
    order: 6,
  },
  {
    id: "org-design",
    name: "디자인",
    parent_id: "org-ceo",
    is_hidden: false,
    order: 7,
  },
  {
    id: "org-mkt",
    name: "마케팅",
    parent_id: "org-ceo",
    is_hidden: false,
    order: 8,
  },
];

export const DEFAULT_HOLIDAYS_2025: HqHolidayItem[] = [
  {
    id: "2025-01-01",
    name: "1월 1일",
    date_text: "1월 1일",
    start_date: "2025-01-01",
    icon: "🌅",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2025-seollal",
    name: "설날",
    date_text: "1월 28일 ~ 1월 30일 (음력 12월 29일 ~ 1월 2일)",
    start_date: "2025-01-28",
    end_date: "2025-01-30",
    icon: "🙇",
    substitute_label: "일요일 대체휴일",
    is_annual: true,
    days_count: 3,
  },
  {
    id: "2025-03-01",
    name: "3 · 1절",
    date_text: "3월 1일 (3월 3일 대체공휴일)",
    start_date: "2025-03-01",
    icon: "🇰🇷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2025-05-01",
    name: "노동절",
    date_text: "5월 1일",
    start_date: "2025-05-01",
    icon: "👷",
    is_mandatory: true,
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2025-05-05",
    name: "어린이날 · 부처님 오신 날",
    date_text: "5월 5일 ~ 5월 6일 (대체공휴일 포함)",
    start_date: "2025-05-05",
    end_date: "2025-05-06",
    icon: "👦",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 2,
  },
  {
    id: "2025-06-06",
    name: "현충일",
    date_text: "6월 6일",
    start_date: "2025-06-06",
    icon: "🇰🇷",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2025-08-15",
    name: "광복절",
    date_text: "8월 15일",
    start_date: "2025-08-15",
    icon: "🇰🇷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2025-10-03",
    name: "개천절",
    date_text: "10월 3일",
    start_date: "2025-10-03",
    icon: "🇰🇷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2025-chuseok",
    name: "추석",
    date_text: "10월 5일 ~ 10월 8일 (대체공휴일 포함)",
    start_date: "2025-10-05",
    end_date: "2025-10-08",
    icon: "🌕",
    substitute_label: "일요일 대체휴일",
    is_annual: true,
    days_count: 3,
  },
  {
    id: "2025-10-09",
    name: "한글날",
    date_text: "10월 9일",
    start_date: "2025-10-09",
    icon: "🇰🇷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2025-12-25",
    name: "크리스마스",
    date_text: "12월 25일",
    start_date: "2025-12-25",
    icon: "🎄",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
];

// Flex 화면(2026년 총 14일)과 100% 일치하는 기본 공휴일 목록
export const DEFAULT_HOLIDAYS_2026: HqHolidayItem[] = [
  {
    id: "2026-01-01",
    name: "1월 1일",
    date_text: "1월 1일",
    start_date: "2026-01-01",
    icon: "🌅",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2026-seollal",
    name: "설날",
    date_text: "2월 16일 ~ 2월 18일 (음력 12월 30일 ~ 1월 2일)",
    start_date: "2026-02-16",
    end_date: "2026-02-18",
    icon: "🙇",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 3,
  },
  {
    id: "2026-03-01",
    name: "3 · 1절",
    date_text: "3월 1일",
    start_date: "2026-03-01",
    icon: "🇰🇷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2026-05-01",
    name: "노동절",
    date_text: "5월 1일",
    start_date: "2026-05-01",
    icon: "👷",
    is_mandatory: true,
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2026-05-05",
    name: "어린이날",
    date_text: "5월 5일",
    start_date: "2026-05-05",
    icon: "👦",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2026-05-24",
    name: "부처님 오신 날",
    date_text: "5월 24일 (음력 4월 8일)",
    start_date: "2026-05-24",
    icon: "🪷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2026-06-03",
    name: "지방 선거일",
    date_text: "6월 3일",
    start_date: "2026-06-03",
    icon: "🗳️",
    is_annual: false,
    days_count: 1,
  },
  {
    id: "2026-06-06",
    name: "현충일",
    date_text: "6월 6일",
    start_date: "2026-06-06",
    icon: "🇰🇷",
    is_annual: true,
    days_count: 0, // 토요일
  },
  {
    id: "2026-07-17",
    name: "제헌절",
    date_text: "7월 17일",
    start_date: "2026-07-17",
    icon: "🇰🇷",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2026-08-15",
    name: "광복절",
    date_text: "8월 15일",
    start_date: "2026-08-15",
    icon: "🇰🇷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2026-chuseok",
    name: "추석",
    date_text: "9월 24일 ~ 9월 26일 (음력 8월 14일 ~ 8월 16일)",
    start_date: "2026-09-24",
    end_date: "2026-09-26",
    icon: "🌕",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 2,
  },
  {
    id: "2026-10-03",
    name: "개천절",
    date_text: "10월 3일",
    start_date: "2026-10-03",
    icon: "🇰🇷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2026-10-09",
    name: "한글날",
    date_text: "10월 9일",
    start_date: "2026-10-09",
    icon: "🇰🇷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2026-12-25",
    name: "크리스마스",
    date_text: "12월 25일",
    start_date: "2026-12-25",
    icon: "🎄",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
];

export const DEFAULT_HOLIDAYS_2027: HqHolidayItem[] = [
  {
    id: "2027-01-01",
    name: "1월 1일",
    date_text: "1월 1일",
    start_date: "2027-01-01",
    icon: "🌅",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2027-seollal",
    name: "설날",
    date_text: "2월 6일 ~ 2월 9일 (대체공휴일 포함)",
    start_date: "2027-02-06",
    end_date: "2027-02-09",
    icon: "🙇",
    substitute_label: "일요일 대체휴일",
    is_annual: true,
    days_count: 3,
  },
  {
    id: "2027-03-01",
    name: "3 · 1절",
    date_text: "3월 1일",
    start_date: "2027-03-01",
    icon: "🇰🇷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2027-05-01",
    name: "노동절",
    date_text: "5월 1일",
    start_date: "2027-05-01",
    icon: "👷",
    is_mandatory: true,
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2027-05-05",
    name: "어린이날",
    date_text: "5월 5일",
    start_date: "2027-05-05",
    icon: "👦",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2027-05-13",
    name: "부처님 오신 날",
    date_text: "5월 13일 (음력 4월 8일)",
    start_date: "2027-05-13",
    icon: "🪷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2027-06-06",
    name: "현충일",
    date_text: "6월 6일",
    start_date: "2027-06-06",
    icon: "🇰🇷",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2027-08-15",
    name: "광복절",
    date_text: "8월 15일 (8월 16일 대체공휴일)",
    start_date: "2027-08-15",
    icon: "🇰🇷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2027-chuseok",
    name: "추석",
    date_text: "9월 14일 ~ 9월 16일",
    start_date: "2027-09-14",
    end_date: "2027-09-16",
    icon: "🌕",
    substitute_label: "일요일 대체휴일",
    is_annual: true,
    days_count: 3,
  },
  {
    id: "2027-10-03",
    name: "개천절",
    date_text: "10월 3일 (10월 4일 대체공휴일)",
    start_date: "2027-10-03",
    icon: "🇰🇷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2027-10-09",
    name: "한글날",
    date_text: "10월 9일 (10월 11일 대체공휴일)",
    start_date: "2027-10-09",
    icon: "🇰🇷",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
  {
    id: "2027-12-25",
    name: "크리스마스",
    date_text: "12월 25일 (12월 27일 대체공휴일)",
    start_date: "2027-12-25",
    icon: "🎄",
    substitute_label: "토·일요일 대체휴일",
    is_annual: true,
    days_count: 1,
  },
];

export const DEFAULT_HQ_COMPANY_SETTINGS: HqCompanySettings = {
  company_name: "(주)천종현수학연구소",
  company_code: "CJH-HQ-2019",
  ceo_names: ["천종현"],
  phone: "031-745-9675",
  founded_date: "2019-08-01",
  address: "경기도 성남시 수정구 복정로 121 (복정동) 402호",
  business_reg_no: "",
  corp_reg_no: "",
  cover_image_url: null,
  logo_image_url: null,
  seals: [],
  holidays_by_year: {
    "2025": DEFAULT_HOLIDAYS_2025,
    "2026": DEFAULT_HOLIDAYS_2026,
    "2027": DEFAULT_HOLIDAYS_2027,
  },
  holiday_groups: [],
  affiliates: [],
  extra_settings: {
    doc_prefix_cert: "CERT",
    doc_prefix_approval: "APR",
    team_lead_max_amount: 300000,
    director_max_amount: 1000000,
    team_lead_max_leave_days: 3,
    default_annual_leave: 15,
    leave_basis: "회계일 기준",
    allow_hourly_leave: true,
    hr_positions: ["대표", "사원", "실장", "팀장"],
    hr_titles: ["사원", "실장", "총괄", "팀장"],
    hr_jobs: [
      "경영",
      "교재 집필",
      "교정",
      "디자인",
      "마케팅",
      "영업",
      "인사",
      "주문",
      "편집",
      "회계",
    ],
    hr_job_groups: [],
    hr_grades: [],
    org_chart_nodes: DEFAULT_ORG_CHART_NODES,
    org_chart_effective_date: "",
    org_chart_memo: "",
    emp_no_locked: false,
    emp_no_policies: [],
    info_approval_policy: {
      require_approval_basic: false,
      require_approval_bank: true,
      require_approval_career: false,
      require_approval_family: true,
      approver_role: "HR_MANAGER",
    },
    custom_info_categories: [],
    custom_info_fields: [],
    doc_folders: DEFAULT_DOC_FOLDERS,
    approval_policies: DEFAULT_APPROVAL_POLICIES,
    approval_templates: DEFAULT_APPROVAL_TEMPLATES,
    approval_labels: [],
    substitute_approvals: [],
    work_rules: DEFAULT_WORK_RULES,
    work_condition_rules: DEFAULT_WORK_CONDITION_RULES,
    work_form_policies: DEFAULT_WORK_FORM_POLICIES,
    overtime_comp_settings: DEFAULT_OVERTIME_COMP_SETTINGS,
    workplaces: DEFAULT_WORKPLACES,
    workplace_ips: DEFAULT_WORKPLACE_IPS,
    annual_leave_settings: DEFAULT_ANNUAL_LEAVE_SETTINGS,
    custom_leaves: DEFAULT_CUSTOM_LEAVES,
    payroll_settings: DEFAULT_PAYROLL_SETTINGS,
    retiree_doc_settings: DEFAULT_RETIREE_DOC_SETTINGS,
    security_settings: DEFAULT_SECURITY_SETTINGS,
    permission_settings: DEFAULT_PERMISSION_SETTINGS,
    integration_settings: DEFAULT_INTEGRATION_SETTINGS,
    workspace_subtitle: "출판 · 연구 본부 올인원 HR",
    enabled_modules: DEFAULT_PRIMARY_ENABLED_MODULES,
  },
};

export interface ExternalCompanySeedMeta {
  companyName?: string;
  companyCode?: string;
  ceoName?: string;
  phone?: string;
  address?: string;
  businessRegNo?: string;
  logoImageUrl?: string | null;
  workspaceSubtitle?: string;
  enabledModules?: HqEnabledModules;
}

/**
 * 외부 기업(EXTERNAL_HQ) 분양 시 천종현수학연구소 고유 데이터(주소·전화·임직원명·출판부서)가
 * 절대 섞이지 않도록 깨끗한 범용 엔터프라이즈 기본 설정을 생성합니다.
 */
export function buildExternalDefaultCompanySettings(
  seed?: ExternalCompanySeedMeta
): HqCompanySettings {
  const companyName = String(seed?.companyName || "").trim() || "기업 본사 워크스페이스";
  const companyCode =
    String(seed?.companyCode || "").trim() ||
    `CORP-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;
  const ceoName = String(seed?.ceoName || "").trim();
  const cleanWorkRules = DEFAULT_WORK_RULES.map((r) => ({
    ...r,
    assigned_members: [],
  }));
  const cleanApprovalPolicies = DEFAULT_APPROVAL_POLICIES.map((pol) => ({
    ...pol,
    cc_list: (pol.cc_list || []).filter((c) => c.kind === "ROLE"),
    steps: (pol.steps || [])
      .map((st) => ({
        ...st,
        assignees: (st.assignees || []).filter((a) => a.kind === "ROLE"),
      }))
      .filter((st) => st.assignees.length > 0)
      .map((st, idx) => ({ ...st, step_order: idx + 1 })),
    requester_rules: [],
  }));
  const cleanOvertimeSettings = {
    ...DEFAULT_OVERTIME_COMP_SETTINGS,
    policies: DEFAULT_OVERTIME_COMP_SETTINGS.policies.map((p) => ({
      ...p,
      assigned_members: [],
    })),
  };
  const cleanAnnualLeaveSettings = {
    ...DEFAULT_ANNUAL_LEAVE_SETTINGS,
    policies: DEFAULT_ANNUAL_LEAVE_SETTINGS.policies.map((p) => ({
      ...p,
      assigned_members: [],
    })),
  };
  const cleanPermGroups = (DEFAULT_PERMISSION_SETTINGS.groups || []).map(
    (g) => ({
      ...g,
      member_names: [],
    })
  );

  return {
    company_name: companyName,
    company_code: companyCode,
    ceo_names: ceoName ? [ceoName] : [],
    phone: String(seed?.phone || "").trim(),
    founded_date: new Date().toISOString().slice(0, 10),
    address: String(seed?.address || "").trim(),
    business_reg_no: String(seed?.businessRegNo || "").trim(),
    corp_reg_no: "",
    cover_image_url: null,
    logo_image_url: seed?.logoImageUrl || null,
    seals: [],
    holidays_by_year: {
      "2025": DEFAULT_HOLIDAYS_2025,
      "2026": DEFAULT_HOLIDAYS_2026,
      "2027": DEFAULT_HOLIDAYS_2027,
    },
    holiday_groups: [],
    affiliates: [],
    extra_settings: {
      ...DEFAULT_HQ_COMPANY_SETTINGS.extra_settings,
      hr_positions: ["대표", "이사", "팀장", "실장", "선임", "사원"],
      hr_titles: ["대표", "본부장", "팀장", "실장", "담당"],
      hr_jobs: [
        "경영",
        "인사·총무",
        "재무·회계",
        "영업",
        "마케팅",
        "기획",
        "운영",
        "개발",
        "디자인",
      ],
      org_chart_nodes: buildExternalOrgChartNodes(companyName),
      approval_policies: cleanApprovalPolicies,
      work_rules: cleanWorkRules,
      overtime_comp_settings: cleanOvertimeSettings,
      annual_leave_settings: cleanAnnualLeaveSettings,
      workplaces: [],
      workplace_ips: [],
      permission_settings: {
        ...DEFAULT_PERMISSION_SETTINGS,
        super_admin_names: ceoName ? [ceoName] : [],
        groups: cleanPermGroups,
      },
      security_settings: {
        ...DEFAULT_SECURITY_SETTINGS,
        allowed_ips: [],
        temp_auth_codes: [],
      },
      workspace_subtitle:
        String(seed?.workspaceSubtitle || "").trim() ||
        "올인원 그룹웨어 · HR 워크스페이스",
      enabled_modules: {
        ...DEFAULT_EXTERNAL_ENABLED_MODULES,
        ...(seed?.enabledModules || {}),
      },
    },
  };
}

export function formatEmpNoPreview(
  policy: HqEmpNoPolicy,
  hireDateIso?: string,
  seq = policy.start_seq || 1
): string {
  const dt = hireDateIso || new Date().toISOString().slice(0, 10);
  const clean = dt.replace(/[^0-9]/g, "");
  const yyyy = clean.slice(0, 4) || String(new Date().getFullYear());
  const mm = clean.slice(4, 6) || "01";

  let dateStr = "";
  if (policy.date_part === "YYYYMM") dateStr = `${yyyy}${mm}`;
  else if (policy.date_part === "YYYY") dateStr = yyyy;
  else if (policy.date_part === "YY") dateStr = yyyy.slice(2, 4);

  const digits = Math.min(6, Math.max(2, Number(policy.seq_digits || 2)));
  const seqStr = String(Math.max(1, seq)).padStart(digits, "0");
  return `${policy.prefix || ""}${dateStr}${seqStr}`;
}

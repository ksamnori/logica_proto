// src/app/api/hq/workflows/route.ts
import { NextRequest, NextResponse } from "next/server";
import { readCompanySettingsServer } from "@/lib/hq/companySettingsServer";
import { DEFAULT_APPROVAL_TEMPLATES } from "@/lib/hq/defaultApprovalPolicies";
import { sendHqPushToMembers } from "@/lib/hq/pushNotificationServer";
import {
  apiFail,
  getSupabaseAdmin,
  requireHqCaller,
} from "@/lib/hq/serverAuth";
import type {
  HqWorkflowFormDef,
  HqWorkflowNotificationItem,
  HqWorkflowSavedView,
} from "@/lib/hq/types";
import {
  appendWorkflowNotificationsServer,
  mutateWorkflowMetaPayload,
  readWorkflowFormsPayload,
  readWorkflowMetaPayload,
  syncWorkflowFormsToCompanySettings,
  writeWorkflowFormsPayload,
} from "@/lib/hq/workflowStorageServer";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const supabaseAdmin = getSupabaseAdmin();
    const [formsPayload, metaPayload, { settings }] = await Promise.all([
      readWorkflowFormsPayload(supabaseAdmin),
      readWorkflowMetaPayload(supabaseAdmin),
      readCompanySettingsServer(supabaseAdmin),
    ]);

    const templates =
      settings.extra_settings?.approval_templates &&
      settings.extra_settings.approval_templates.length > 0
        ? settings.extra_settings.approval_templates
        : DEFAULT_APPROVAL_TEMPLATES;

    const canManageForms =
      caller.isHqAdmin || caller.isHrManager || caller.rankLevel >= 4;
    const canManageCompanyArchive =
      caller.isHqAdmin || caller.isHrManager || caller.rankLevel >= 4;

    return NextResponse.json({
      success: true,
      data: {
        categories: formsPayload.categories,
        forms: formsPayload.forms,
        starredDocIds: metaPayload.starredByUser[caller.userId] || [],
        savedViews: metaPayload.savedViewsByUser[caller.userId] || [],
        approvalTemplates: templates,
        canManageForms,
        canManageCompanyArchive,
      },
    });
  } catch (e: any) {
    console.error("HQ workflows GET error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const body = await req.json();
    const action = String(body?.action || "").toUpperCase();
    const supabaseAdmin = getSupabaseAdmin();
    const nowIso = new Date().toISOString();
    const actorLabel = `${caller.name} (${caller.jobTitle})`;

    const canManageForms =
      caller.isHqAdmin || caller.isHrManager || caller.rankLevel >= 4;

    // 1) 개인 즐겨찾기(중요 ★) 토글
    if (action === "TOGGLE_STAR") {
      const approvalId = String(body?.approval_id || "").trim();
      if (!approvalId) return apiFail("문서 ID가 없습니다.");
      const starredDocIds = await mutateWorkflowMetaPayload<string[]>(
        supabaseAdmin,
        (meta) => {
          const prev = new Set(meta.starredByUser[caller.userId] || []);
          if (prev.has(approvalId)) prev.delete(approvalId);
          else prev.add(approvalId);
          const nextArr = Array.from(prev);
          meta.starredByUser[caller.userId] = nextArr;
          return { nextMeta: meta, result: nextArr };
        }
      );
      return NextResponse.json({
        success: true,
        data: { starredDocIds },
      });
    }

    // 2) 보기 저장 / 삭제
    if (action === "SAVE_VIEW") {
      const view = body?.view as HqWorkflowSavedView | undefined;
      if (!view || !String(view.name || "").trim()) {
        return apiFail("저장할 보기 이름을 입력해 주세요.");
      }
      const newView: HqWorkflowSavedView = {
        ...view,
        id: view.id || `vw-${Date.now()}`,
        name: String(view.name).trim(),
      };
      const savedViews = await mutateWorkflowMetaPayload<HqWorkflowSavedView[]>(
        supabaseAdmin,
        (meta) => {
          const curList = [...(meta.savedViewsByUser[caller.userId] || [])];
          const idx = curList.findIndex((v) => v.id === newView.id);
          if (idx >= 0) curList[idx] = newView;
          else curList.push(newView);
          meta.savedViewsByUser[caller.userId] = curList;
          return { nextMeta: meta, result: curList };
        }
      );
      return NextResponse.json({
        success: true,
        data: { savedViews },
      });
    }

    if (action === "DELETE_VIEW") {
      const viewId = String(body?.view_id || "").trim();
      const savedViews = await mutateWorkflowMetaPayload<HqWorkflowSavedView[]>(
        supabaseAdmin,
        (meta) => {
          const nextList = (meta.savedViewsByUser[caller.userId] || []).filter(
            (v) => v.id !== viewId
          );
          meta.savedViewsByUser[caller.userId] = nextList;
          return { nextMeta: meta, result: nextList };
        }
      );
      return NextResponse.json({
        success: true,
        data: { savedViews },
      });
    }

    // 3) 문서 의견/코멘트 스레드 등록 (기안자·결재자·참조자 소통 — 댓글 알림은 알림 설정과 무관하게 전원 수신)
    if (action === "ADD_COMMENT") {
      const approvalId = String(body?.approval_id || "").trim();
      const content = String(body?.content || "").trim();
      if (!approvalId || !content) {
        return apiFail("의견 내용을 입력해 주세요.");
      }
      const newComment = {
        id: `cmt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        author_id: caller.userId,
        author_name: caller.name,
        author_dept: caller.department || "본부",
        content,
        created_at: nowIso,
      };
      const docMeta = await mutateWorkflowMetaPayload(supabaseAdmin, (meta) => {
        const existing = meta.docMetaById[approvalId]
          ? { ...meta.docMetaById[approvalId] }
          : {
              approval_id: approvalId,
              form_id: null,
              form_title: "",
              form_icon: "📋",
              cc_member_ids: [],
              cc_member_names: [],
              field_values: {},
              attachments: [],
              comments: [],
            };
        existing.comments = [...(existing.comments || []), newComment];
        meta.docMetaById[approvalId] = existing;
        return { nextMeta: meta, result: existing };
      });

      // 댓글 알림 생성 (플렉스 정책: 댓글 알림은 참조인의 알림 없음/완료 시 알림 설정과 관계없이 모두 수신)
      try {
        const [{ data: docRow }, { data: stepRows }, { data: instRows }] =
          await Promise.all([
            supabaseAdmin
              .from("hq_approval_doc")
              .select("approval_id, doc_no, title, drafter_id")
              .eq("approval_id", approvalId)
              .maybeSingle(),
            supabaseAdmin
              .from("hq_approval_step")
              .select("approver_id")
              .eq("approval_id", approvalId),
            supabaseAdmin
              .from("instructor")
              .select("instructor_id, name, tenant_id, status")
              .neq("status", "퇴직")
              .neq("status", "퇴사"),
          ]);

        if (docRow) {
          const nameToId = new Map<string, string>();
          (instRows || []).forEach((r: any) => {
            if (
              r?.tenant_id &&
              caller.hqTenantIds.has(String(r.tenant_id)) &&
              r?.name &&
              r?.instructor_id
            ) {
              nameToId.set(String(r.name).trim(), String(r.instructor_id));
            }
          });

          const recipients = new Set<string>();
          if (docRow.drafter_id) recipients.add(String(docRow.drafter_id));
          (stepRows || []).forEach((s: any) => {
            if (s?.approver_id) recipients.add(String(s.approver_id));
          });
          (docMeta.cc_member_ids || []).forEach((id) => {
            if (id) recipients.add(String(id));
          });
          (docMeta.cc_member_names || []).forEach((nm) => {
            const found = nameToId.get(String(nm || "").trim());
            if (found) recipients.add(found);
          });
          recipients.delete(caller.userId);

          const targetIds = Array.from(recipients);
          if (targetIds.length > 0) {
            const preview =
              content.length > 36 ? `${content.slice(0, 36)}…` : content;
            const commentNotifs: HqWorkflowNotificationItem[] = targetIds.map(
              (uid, idx) => ({
                id: `wfntf-${Date.now()}-${idx}-${Math.random()
                  .toString(36)
                  .slice(2, 6)}`,
                recipient_id: uid,
                approval_id: approvalId,
                doc_no: docRow.doc_no || undefined,
                doc_title: String(docRow.title || ""),
                kind: "DOC_COMMENT",
                actor_name: caller.name,
                message: `${caller.name} 님이 「${docRow.title}」에 댓글을 남겼습니다: "${preview}"`,
                created_at: nowIso,
                read_at: null,
              })
            );
            await appendWorkflowNotificationsServer(
              supabaseAdmin,
              commentNotifs
            );
            void sendHqPushToMembers(supabaseAdmin, {
              targetMemberIds: targetIds,
              excludeMemberId: caller.userId,
              title: "💬 결재 문서 새 댓글",
              body: `${caller.name} (${docRow.title}): ${preview}`,
              data: {
                targetTab: "APPROVALS",
                approvalId,
                eventType: "APPROVAL_COMMENT",
              },
            });
          }
        }
      } catch {
        // ignore comment notification errors
      }

      return NextResponse.json({
        success: true,
        data: { docMeta },
      });
    }

    // 4) 상단 워크플로우 알림 읽음 처리 (단건 / 문서별 / 전체 읽음)
    if (action === "MARK_NOTIFICATIONS_READ") {
      const markAll = Boolean(body?.all);
      const targetNotifId = String(body?.notification_id || "").trim();
      const targetApprovalId = String(body?.approval_id || "").trim();

      const updatedNotifs = await mutateWorkflowMetaPayload<
        HqWorkflowNotificationItem[]
      >(supabaseAdmin, (meta) => {
        const curList = Array.isArray(meta.notificationsByUser[caller.userId])
          ? meta.notificationsByUser[caller.userId]
          : [];
        const nextList = curList.map((n) => {
          if (n.read_at) return n;
          if (
            markAll ||
            (targetNotifId && n.id === targetNotifId) ||
            (targetApprovalId && n.approval_id === targetApprovalId)
          ) {
            return { ...n, read_at: nowIso };
          }
          return n;
        });
        meta.notificationsByUser[caller.userId] = nextList;
        return { nextMeta: meta, result: nextList };
      });

      return NextResponse.json({
        success: true,
        data: {
          notifications: updatedNotifs,
          unreadNotificationCount: updatedNotifs.filter((n) => !n.read_at)
            .length,
        },
      });
    }

    // 양식 관리(추가·수정·복제·삭제·분류수정) 권한 검사
    if (!canManageForms) {
      return apiFail(
        "워크플로우 양식 관리는 인사관리자 또는 임원·최고관리자만 가능합니다.",
        403
      );
    }

    const formsPayload = await readWorkflowFormsPayload(supabaseAdmin);

    if (action === "SAVE_FORM") {
      const incoming = body?.form as Partial<HqWorkflowFormDef> | undefined;
      const title = String(incoming?.title || "").trim();
      if (!title) return apiFail("양식 이름을 입력해 주세요.");

      const formId = String(incoming?.id || `wf-custom-${Date.now()}`).trim();
      const categoryName = String(
        incoming?.category_name || formsPayload.categories[0] || "일반 · 계정"
      ).trim();

      const nextCategories = formsPayload.categories.includes(categoryName)
        ? formsPayload.categories
        : [...formsPayload.categories, categoryName];

      const normalizedForm: HqWorkflowFormDef = {
        id: formId,
        category_name: categoryName,
        title,
        description: String(incoming?.description || "").trim(),
        icon: String(incoming?.icon || "📋").trim() || "📋",
        icon_bg: incoming?.icon_bg || "#f1f5f9",
        mapped_doc_type: (["GENERAL", "LEAVE", "PURCHASE", "EXPENSE"].includes(
          String(incoming?.mapped_doc_type)
        )
          ? incoming?.mapped_doc_type
          : "GENERAL") as HqWorkflowFormDef["mapped_doc_type"],
        fields: Array.isArray(incoming?.fields) ? incoming!.fields : [],
        body_template: String(incoming?.body_template || ""),
        ref_file_url: incoming?.ref_file_url || null,
        ref_file_name: incoming?.ref_file_name || null,
        attachment_mode:
          incoming?.attachment_mode === "NONE" ||
          incoming?.attachment_mode === "REQUIRED"
            ? incoming.attachment_mode
            : "OPTIONAL",
        _attachment_optional_v2: true,
        use_body: incoming?.use_body !== false,
        allow_doc_edit: incoming?.allow_doc_edit !== false,
        is_smart_form: Boolean(incoming?.is_smart_form),
        allow_edit: incoming?.allow_edit !== false,
        per_requester: Boolean(incoming?.per_requester),
        cc_list: Array.isArray(incoming?.cc_list) ? incoming!.cc_list : [],
        steps: Array.isArray(incoming?.steps) ? incoming!.steps : [],
        requester_rules: Array.isArray(incoming?.requester_rules)
          ? incoming!.requester_rules
          : undefined,
        auto_delegation:
          incoming?.auto_delegation &&
          typeof incoming.auto_delegation === "object"
            ? incoming.auto_delegation
            : undefined,
        updated_at: nowIso,
      };

      const existingIdx = formsPayload.forms.findIndex((f) => f.id === formId);
      const nextForms = [...formsPayload.forms];
      if (existingIdx >= 0) nextForms[existingIdx] = normalizedForm;
      else nextForms.push(normalizedForm);

      const nextDeleted = (formsPayload.deletedFormIds || []).filter(
        (id) => id !== formId
      );

      await writeWorkflowFormsPayload(supabaseAdmin, {
        categories: nextCategories,
        forms: nextForms,
        deletedFormIds: nextDeleted,
      });
      await syncWorkflowFormsToCompanySettings(
        supabaseAdmin,
        nextForms,
        actorLabel
      );

      return NextResponse.json({
        success: true,
        data: { categories: nextCategories, forms: nextForms, savedForm: normalizedForm },
      });
    }

    if (action === "DUPLICATE_FORM") {
      const sourceId = String(body?.form_id || "").trim();
      const src = formsPayload.forms.find((f) => f.id === sourceId);
      if (!src) return apiFail("복제할 원본 양식을 찾을 수 없습니다.", 404);

      const cloned: HqWorkflowFormDef = {
        ...src,
        id: `wf-copy-${Date.now()}`,
        title: `${src.title} (복사본)`,
        updated_at: nowIso,
      };
      const nextForms = [...formsPayload.forms, cloned];
      await writeWorkflowFormsPayload(supabaseAdmin, {
        ...formsPayload,
        forms: nextForms,
      });
      await syncWorkflowFormsToCompanySettings(
        supabaseAdmin,
        nextForms,
        actorLabel
      );

      return NextResponse.json({
        success: true,
        data: { categories: formsPayload.categories, forms: nextForms },
      });
    }

    if (action === "DELETE_FORM") {
      const targetId = String(body?.form_id || "").trim();
      const nextForms = formsPayload.forms.filter((f) => f.id !== targetId);
      const nextDeleted = Array.from(
        new Set([...(formsPayload.deletedFormIds || []), targetId])
      );
      await writeWorkflowFormsPayload(supabaseAdmin, {
        ...formsPayload,
        forms: nextForms,
        deletedFormIds: nextDeleted,
      });
      await syncWorkflowFormsToCompanySettings(
        supabaseAdmin,
        nextForms,
        actorLabel
      );

      return NextResponse.json({
        success: true,
        data: { categories: formsPayload.categories, forms: nextForms },
      });
    }

    if (action === "SAVE_CATEGORIES") {
      const nextCats: string[] = Array.isArray(body?.categories)
        ? body.categories
            .map((c: any) => String(c || "").trim())
            .filter(Boolean)
        : formsPayload.categories;
      const renameMap: Record<string, string> =
        body?.renameMap && typeof body.renameMap === "object"
          ? body.renameMap
          : {};

      const fallbackCat = nextCats[0] || "일반 · 계정";
      const nextForms = formsPayload.forms.map((f) => {
        const mapped = renameMap[f.category_name] || f.category_name;
        return {
          ...f,
          category_name: nextCats.includes(mapped) ? mapped : fallbackCat,
        };
      });

      await writeWorkflowFormsPayload(supabaseAdmin, {
        ...formsPayload,
        categories: nextCats.length > 0 ? nextCats : [fallbackCat],
        forms: nextForms,
      });

      return NextResponse.json({
        success: true,
        data: {
          categories: nextCats.length > 0 ? nextCats : [fallbackCat],
          forms: nextForms,
        },
      });
    }

    return apiFail("지원하지 않는 요청입니다.");
  } catch (e: any) {
    console.error("HQ workflows POST error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}

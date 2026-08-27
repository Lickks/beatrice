/**
 * submit_feedback —— 把 agent 整理好的用户反馈提交为 Beatrice 业务主仓的 GitLab issue。
 *
 * 流程上的确定性约束全部由 host 侧代码保证(规则 9):
 *  - 工具被调用后 host 会在 App 内弹出系统确认卡片,用户可编辑/确认/取消,
 *    确认是通往提交的唯一路径(handler 在 main 进程挂起等待)。
 *  - agent 初稿进入确认卡前会做高置信度隐私脱敏;确认卡仍展示最终公开内容,
 *    用户编辑后的内容视为用户明确确认。
 *  - host 在确认前确定并展示真实提交身份；确认后失败也不会静默切换身份。
 *  - 环境信息(客户端版本 / 版本区域 / OS / Harness / 模型 ID / 界面语言)由 host 自动
 *    附加,agent 无法也无需填写。版本区域(CN / Dev;默认 global 不标注)是构建期身份,
 *    agent 更猜不到。
 *  - 成功返回 issue 编号,agent 如实转告即可。
 * 本文件只承载工具 schema + 描述(对 LLM 的流程指引)和 host 回调的 payload 整形。
 */

import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';
import {
  SUBMIT_FEEDBACK_BODY_DOC,
  SUBMIT_FEEDBACK_BODY_MAX,
  SUBMIT_FEEDBACK_BODY_MIN,
  SUBMIT_FEEDBACK_DESCRIPTION,
  SUBMIT_FEEDBACK_TITLE_DOC,
  SUBMIT_FEEDBACK_TITLE_MAX,
  SUBMIT_FEEDBACK_TITLE_MIN,
  SUBMIT_FEEDBACK_TOOL_NAME,
  SUBMIT_FEEDBACK_TYPE_DOC,
} from './submit_feedback_contract.js';

/** host 确认 + 提交成功后的返回。 */
export interface SubmitGithubIssueHostOk {
  ok: true;
  issueNumber: number;
  issueUrl: string;
  /** 用户在确认卡片里最终确认的标题(可能与 agent 传入的不同)。 */
  finalTitle: string;
  /** 用户在确认卡片里改过 title/body/type 时为 true。 */
  editedByUser: boolean;
  /** agent 初稿进入确认卡前是否命中过常见敏感信息并被自动替换。 */
  privacyRedacted?: boolean;
}

export type SubmitGithubIssueHostErrorCode =
  | 'USER_CANCELLED'
  | 'CONFIRM_TIMEOUT'
  | 'HOST_NOT_READY'
  | 'AUTH_NOT_READY'
  | 'NETWORK_ERROR'
  | 'SERVER_ERROR';

export interface SubmitGithubIssueHostErr {
  ok: false;
  errorCode: SubmitGithubIssueHostErrorCode;
  message: string;
}

export type SubmitGithubIssueHostResult =
  | SubmitGithubIssueHostOk
  | SubmitGithubIssueHostErr;

export interface SubmitGithubIssueDeps {
  getSessionContext: () => {
    sessionId?: string;
    agentKind: 'claude-code' | 'codex' | 'pi';
    workingDir: string;
  };
  /** host 回调:弹确认卡片 → 用户确认后提交到 server。 */
  submit: (req: {
    sessionId: string;
    agentKind: 'claude-code';
    workingDir: string;
    title: string;
    body: string;
    type: 'bug' | 'feature';
  }) => Promise<SubmitGithubIssueHostResult>;
}

export function registerSubmitGithubIssueTool(
  registry: XdtHelperToolRegistry,
  deps: SubmitGithubIssueDeps,
): void {
  registry.register({
    name: SUBMIT_FEEDBACK_TOOL_NAME,
    category: 'feedback',
    description: SUBMIT_FEEDBACK_DESCRIPTION,
    inputShape: {
      title: z
        .string()
        .min(SUBMIT_FEEDBACK_TITLE_MIN)
        .max(SUBMIT_FEEDBACK_TITLE_MAX)
        .describe(SUBMIT_FEEDBACK_TITLE_DOC),
      body: z
        .string()
        .min(SUBMIT_FEEDBACK_BODY_MIN)
        .max(SUBMIT_FEEDBACK_BODY_MAX)
        .describe(SUBMIT_FEEDBACK_BODY_DOC),
      type: z.enum(['bug', 'feature']).describe(SUBMIT_FEEDBACK_TYPE_DOC),
    },
    handler: async ({ title, body, type }) => {
      const ctx = deps.getSessionContext();
      if (!ctx.sessionId) {
        return errorPayload(
          'NO_SESSION_CONTEXT',
          `当前 MCP 调用没有绑定 ${BRAND_NAME} session,无法弹出确认卡片。请告知用户在具体会话里发起 issue 提交。`,
        );
      }

      // issue 提交只在 Claude Code harness 下成立(确认卡片的 harness 字段是它)。
      if (ctx.agentKind !== 'claude-code') {
        return errorPayload(
          'UNSUPPORTED_HARNESS',
          `当前会话不是 Claude Code harness,${BRAND_NAME} 的 issue 确认卡片只支持 Claude Code。`,
        );
      }

      const result = await deps.submit({
        sessionId: ctx.sessionId,
        agentKind: ctx.agentKind,
        workingDir: ctx.workingDir,
        title: title.trim(),
        body: body.trim(),
        type,
      });

      if (!result.ok) {
        return errorPayload(result.errorCode, result.message);
      }

      return okPayload({
        issue_number: result.issueNumber,
        issue_url: result.issueUrl,
        final_title: result.finalTitle,
        edited_by_user: result.editedByUser,
        privacy_redacted: result.privacyRedacted === true,
      });
    },
  });
}

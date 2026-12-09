import type { InspectionModel } from "./types";

export type ModelKind = NonNullable<InspectionModel["kind"]>;
export const modelKindLabels: Record<ModelKind, string> = {
  moderation: "专用审核模型",
  multimodal: "通用多模态模型",
};

interface Rule {
  id: string;
  name: string;
  preset: boolean;
  enabled: boolean;
}
export interface HeaderRule extends Rule {
  mime: string;
  signature: string;
  offset: number;
}
export interface PromptRule extends Rule {
  prompt: string;
  keywords: string[];
  modelKind: ModelKind;
  modelId: string;
}

export const inspectionModelDefaults: InspectionModel[] = [
  {
    id: "model-moderation-demo",
    name: "内容安全分类器",
    kind: "moderation",
    purpose: "多媒体内容核查",
    endpoint: "https://inspection.example.com/moderation",
    model: "media-safety",
    enabled: true,
    credentialSet: false,
  },
  {
    id: "model-multimodal-demo",
    name: "多模态内容复核",
    kind: "multimodal",
    purpose: "多媒体内容核查",
    endpoint: "https://inspection.example.com/multimodal",
    model: "vision-language",
    enabled: true,
    credentialSet: false,
  },
];

export function createInspectionDefaults(): {
  headerRules: HeaderRule[];
  promptRules: PromptRule[];
} {
  const preset = { preset: true, enabled: true };
  return {
    headerRules: [
      {
        ...preset,
        id: "header-png",
        name: "PNG 图片",
        mime: "image/png",
        signature: "89 50 4E 47 0D 0A 1A 0A",
        offset: 0,
      },
      {
        ...preset,
        id: "header-jpeg",
        name: "JPEG 图片",
        mime: "image/jpeg",
        signature: "FF D8 FF",
        offset: 0,
      },
      {
        ...preset,
        id: "header-pdf",
        name: "PDF 文档",
        mime: "application/pdf",
        signature: "25 50 44 46 2D",
        offset: 0,
      },
      {
        ...preset,
        id: "header-zip",
        name: "ZIP 文件条目",
        mime: "application/zip",
        signature: "50 4B 03 04",
        offset: 0,
      },
    ],
    promptRules: [
      {
        ...preset,
        id: "prompt-leaders",
        name: "领导人相关内容",
        modelKind: "multimodal",
        modelId: "model-multimodal-demo",
        prompt:
          "根据文件中明确可见的文字、称谓及上下文，标记涉及领导人或公开讲话的片段。区分新闻报道、历史资料与疑似冒用身份的内容。证据不足时标记为待复核，并列出原文依据。",
        keywords: ["领导人", "国家元首", "公开讲话"],
      },
      {
        ...preset,
        id: "prompt-adult",
        name: "鉴黄",
        modelKind: "moderation",
        modelId: "model-moderation-demo",
        prompt:
          "识别露骨性内容，区分医学、教育和艺术表达。记录风险类别和对应片段，对上下文不足的文件标记为待复核。",
        keywords: ["色情", "露骨性内容"],
      },
      {
        ...preset,
        id: "prompt-violence",
        name: "暴力内容",
        modelKind: "moderation",
        modelId: "model-moderation-demo",
        prompt:
          "识别文件中出现的暴力伤害、血腥场景或暴力威胁，结合新闻、虚构和教育语境给出风险类别，标明需要人工复核的位置。",
        keywords: ["暴力", "血腥", "暴力威胁"],
      },
    ],
  };
}

function normalizeRule<T extends Rule>(value: T, existing: T[]): T {
  const name = value.name.trim();
  if (!name) throw new Error("请输入规则名称。");
  if (
    existing.some(
      (rule) =>
        rule.id !== value.id && rule.name.toLowerCase() === name.toLowerCase(),
    )
  ) {
    throw new Error("同名规则已存在。");
  }
  return {
    ...value,
    name,
    preset: existing.find((rule) => rule.id === value.id)?.preset ?? false,
  };
}

const hexPairs = /^(?:[0-9a-f]{2}\s*)+$/i;

export function normalizeHeaderRule(
  value: HeaderRule,
  existing: HeaderRule[],
): HeaderRule {
  const rule = normalizeRule(value, existing);
  const mime = rule.mime.trim().toLowerCase();
  const signature = rule.signature.trim();
  if (!/^[a-z\d][a-z\d!#$&^_.+-]*\/[a-z\d][a-z\d!#$&^_.+-]*$/i.test(mime)) {
    throw new Error("请输入有效的 MIME 类型，例如 image/png。");
  }
  if (!Number.isSafeInteger(rule.offset) || rule.offset < 0) {
    throw new Error("起始偏移须为非负整数。");
  }
  if (!hexPairs.test(signature))
    throw new Error("文件头须为完整的十六进制字节，例如 FF D8 FF。");
  return {
    ...rule,
    mime,
    signature: signature
      .toUpperCase()
      .match(/[A-F\d]{2}/g)!
      .join(" "),
  };
}

// The offset is relative to the start of the file, including at nonzero offsets.
export function matchesHeader(rule: HeaderRule, bytes: Uint8Array): boolean {
  if (
    !rule.enabled ||
    !Number.isSafeInteger(rule.offset) ||
    rule.offset < 0 ||
    !hexPairs.test(rule.signature)
  )
    return false;
  const octets = rule.signature.match(/[a-f\d]{2}/gi)!;
  if (octets.length > bytes.length - rule.offset) return false;
  return octets.every((hex, i) => bytes[rule.offset + i] === parseInt(hex, 16));
}

export function splitKeywords(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[，,\n、]+/)
        .map((word) => word.trim())
        .filter(Boolean),
    ),
  ];
}

export function promptAvailable(
  rule: PromptRule,
  models: InspectionModel[],
): boolean {
  return (
    rule.enabled &&
    models.some(
      (model) =>
        model.id === rule.modelId &&
        model.enabled &&
        (model.kind ?? "moderation") === rule.modelKind,
    )
  );
}

export function normalizePromptRule(
  value: PromptRule,
  existing: PromptRule[],
  models: InspectionModel[],
): PromptRule {
  const rule = normalizeRule(value, existing);
  const prompt = rule.prompt.trim();
  const keywords = splitKeywords(rule.keywords.join("\n"));
  if (!prompt || !keywords.length)
    throw new Error("请填写提示词和至少一个关键词。");
  if (rule.modelKind !== "moderation" && rule.modelKind !== "multimodal")
    throw new Error("请选择有效的模型类型。");
  if (rule.enabled && !promptAvailable(rule, models))
    throw new Error("请选择已启用且类型相符的核查模型。");
  return { ...rule, prompt, keywords };
}

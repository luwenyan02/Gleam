/**
 * 拾光 2.0 精简本机智能体（agent-lite）模块入口。
 * 采用线性消息历史、固定本机工具、会话级多源授权与精确金额追溯提示。
 */
export const AGENT_LITE_SETTING_KEY = 'life.agentLite' as const;
export * from './loop';
export * from './tools';
export * from './consent';
export * from './transcript';
export * from './money';
export * from './runLiteTask';

-- PRD 1.2 R4：新建分组默认开启「请求协议优先」与「允许协议转换」。
-- 仅调整列默认值，不回写已存在分组的显式配置。
ALTER TABLE octafuse_gateway.moonlight_gateway_groups
  ALTER COLUMN allow_protocol_conversion SET DEFAULT TRUE;

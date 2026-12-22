import { z } from "zod";

/** 效果的封闭写权限集合；插件提交的效果只携带权限标识，授权来源必须是权威声明。 */
export const EffectPermissionSchema = z.enum(["body_facts_write"]);
export type EffectPermission = z.infer<typeof EffectPermissionSchema>;

/** operation/宿主定义上的权限声明，缺失表示不授予任何写权限。 */
export const OperationEffectPermissionsSchema = z.array(EffectPermissionSchema);
export type OperationEffectPermissions = z.infer<typeof OperationEffectPermissionsSchema>;

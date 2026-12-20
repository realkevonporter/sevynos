// Types for "@sevynos/agent" (DESIGN.md §3). The runtime is the
// SDK in v2/app-build (Metro resolver for Fabric bundles,
// esbuild alias in build-app.mjs for reconciler bundles);
// both implement this contract.
declare module "@sevynos/agent" {
  export type AgentRisk = "routine" | "sensitive" | "destructive";

  export interface ParamSchema {
    type: string;
    required?: boolean;
    describe?: string;
    maxLength?: number;
    pattern?: string;
    accept?: string[];
    values?: string[];
    min?: number;
    max?: number;
    sensitive?: boolean;
  }

  export interface ActionContext {
    invokedBy: string;
    consentId?: string;
    signal?: unknown;
  }

  export interface ActionDef {
    name: string;
    description: string;
    risk: AgentRisk;
    foreground: boolean;
    params: Record<string, ParamSchema>;
    undo?: string;
    run: (params: any, ctx: ActionContext) => Promise<any> | any;
  }

  export interface AgentDeclaration {
    description: string;
    state?: () => Record<string, unknown>;
    actions: ActionDef[];
  }

  export class ActionError extends Error {
    code: string;
    constructor(code: string, message: string);
  }

  type ParamOpts = {
    required?: boolean;
    describe?: string;
    maxLength?: number;
    pattern?: string;
    accept?: string[];
    min?: number;
    max?: number;
    sensitive?: boolean;
  };

  export const param: {
    string(opts?: ParamOpts): ParamSchema;
    number(opts?: ParamOpts): ParamSchema;
    boolean(opts?: ParamOpts): ParamSchema;
    path(opts?: ParamOpts): ParamSchema;
    file(opts?: ParamOpts): ParamSchema;
    user(opts?: ParamOpts): ParamSchema;
    money(opts?: ParamOpts): ParamSchema;
    secret(opts?: ParamOpts): ParamSchema;
    enum(values: string[], opts?: ParamOpts): ParamSchema;
  };

  export function action(
    name: string,
    def: {
      description: string;
      risk: AgentRisk;
      foreground?: boolean;
      params?: Record<string, ParamSchema>;
      undo?: string;
      run: ActionDef["run"];
    },
  ): ActionDef;

  export function declareActions(decl: AgentDeclaration): void;
}

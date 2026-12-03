import { describe, it, expect } from 'vitest';
import {
  generateMethodStub,
  getMethodNameForTemplate,
  retargetMethodCode,
  METHOD_TYPE_ACTION,
  METHOD_TYPE_CONDITION,
  type MethodType,
} from '../templates/index.js';
import type { CodeTemplateType } from '../types/messages.js';

const TEMPLATES: CodeTemplateType[] = ['unity', 'godot', 'unreal'];
const METHOD_TYPES: MethodType[] = [METHOD_TYPE_CONDITION, METHOD_TYPE_ACTION];

describe('retargetMethodCode', () => {
  for (const template of TEMPLATES) {
    for (const methodType of METHOD_TYPES) {
      it(`turns a ${template} ${methodType} stub for one node into the stub for another`, () => {
        const from = generateMethodStub(getMethodNameForTemplate(12, methodType, template), methodType, template);
        const to = generateMethodStub(getMethodNameForTemplate(345, methodType, template), methodType, template);
        expect(retargetMethodCode(from, 12, 345, methodType, template)).toBe(to);
      });
    }
  }

  it('keeps the user code and references to other nodes', () => {
    const code = `    [NodeCondition(12)]
    public static bool Node_12_Condition(IDialogueContext ctx)
    {
        // Node_120_Condition and Node_1_Condition are other nodes
        return Node_120_Condition(ctx) && GameState.Gold > 12;
    }`;
    const result = retargetMethodCode(code, 12, 7, METHOD_TYPE_CONDITION, 'unity');
    expect(result).toContain('[NodeCondition(7)]');
    expect(result).toContain('bool Node_7_Condition(');
    expect(result).toContain('return Node_120_Condition(ctx) && GameState.Gold > 12;');
    expect(result).toContain('Node_1_Condition are other nodes');
  });

  it('only rewrites the given method type', () => {
    const code = 'NODE_CONDITION(12)\n{ return true; }\n// NODE_ACTION(12)';
    const result = retargetMethodCode(code, 12, 7, METHOD_TYPE_CONDITION, 'unreal');
    expect(result).toBe('NODE_CONDITION(7)\n{ return true; }\n// NODE_ACTION(12)');
  });

  it('does not touch longer ids that start with the same digits', () => {
    expect(retargetMethodCode('func cond_12(ctx) -> bool:\n\treturn cond_123(ctx)', 12, 9, METHOD_TYPE_CONDITION, 'godot'))
      .toBe('func cond_9(ctx) -> bool:\n\treturn cond_123(ctx)');
    expect(retargetMethodCode('[NodeAction(123)]', 12, 9, METHOD_TYPE_ACTION, 'unity')).toBe('[NodeAction(123)]');
  });
});

import { PRESERVED_TOOL_DIAGNOSTIC_CODES } from '@cindy/maker-shared/tool-result-compaction';

// Match only fixed, complete codes and retain no result text.
export const compactToolDiagnosticsSql = `(
  SELECT json_group_array(value)
  FROM json_each('${JSON.stringify(PRESERVED_TOOL_DIAGNOSTIC_CODES)}')
  WHERE instr(content, json_quote(value)) > 0
     OR instr(content, char(92) || char(34) || value || char(92) || char(34)) > 0
)`;

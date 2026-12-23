import { defineTool } from "eve/tools";
import { assessmentInput, recordMergeAssessment } from "@/merge-assessment";

export default defineTool({
  description:
    "Record the completed review's merge assessment for the current PR and head SHA. Account for every material change. This records review judgment; merge-reviewed-pull-request separately checks fresh GitHub readiness. Copy the returned status line verbatim into the PR summary, with your rationale, before merging.",
  inputSchema: assessmentInput,
  execute(input, ctx) {
    return recordMergeAssessment(input, ctx);
  },
  toModelOutput(output) {
    return {
      type: "text",
      value: `Copy this line verbatim into the PR summary:\n${output.statusLine}`,
    };
  },
});

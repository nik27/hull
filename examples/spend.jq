# The spend as it ticks, then how the run ended, from hull's JSON stream:
#   hull run "<task>" --json | jq -r -f examples/spend.jq
# Stops on a schema it was not written for, rather than misreading it.
if .schema != 1 then error("hull printed schema \(.schema); this filter reads schema 1")
elif .type == "spend" then "spent \(.spentUsd) USD"
elif .type == "end" then "\(.run.outcome) · " + (if .run.spentUsd == null then "not metered" else "spent \(.run.spentUsd) USD" end)
else empty
end

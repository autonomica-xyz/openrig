cd /tmp/factory-modeltest
export PI_CODING_AGENT_DIR=/tmp/factory-modeltest/agent
for m in omp/anthropic/claude-sonnet-5-6 omp/devin/swe-2-flash; do
  rm -rf wd; mkdir wd; echo "factory-marker-7319" > wd/marker.txt
  printf "## tool test %s: " "$m"
  (cd wd && timeout 180 pi -p --no-session --model "$m" "Read the file marker.txt using your tools and reply with only its contents." > ../out.txt 2>&1; echo exit=$?)
  grep -vE "^\s+at " out.txt | tail -4 | cut -c1-200 | tr "\n" " "; echo
done

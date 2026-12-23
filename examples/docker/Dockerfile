# Rastro in a container, as a normal user, with Chromium's sandbox on.
#
#   docker build -t rastro examples/docker
#   docker run --rm -it --init --ipc=host \
#     --security-opt seccomp=seccomp_profile.json rastro bash
#
# Docker's default seccomp profile forbids the namespaces the sandbox is made
# of. seccomp_profile.json is the one Playwright publishes for this:
# https://playwright.dev/docs/docker#crawling-and-scraping
# Where it cannot be used, RASTRO_NO_SANDBOX=1 runs without the sandbox, and
# Rastro warns every time: only for sites you trust.

# Keep the tag equal to the playwright-core version in Rastro's package.json.
FROM mcr.microsoft.com/playwright:v1.66.1-noble

RUN npm install -g @rixmerz/rastro

USER pwuser
WORKDIR /home/pwuser

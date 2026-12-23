# Design

## One place that sees every request

The guard sits on the browser target with CDP's `Fetch` domain and auto-attach,
instead of a Playwright route for each page. A route starts after a popup has sent
its first request, does not see workers, and turns off the HTTP cache. Sitting on
the browser also gives the recorder a second witness: what leaves and is not in a
page's trace is still counted and said.

## The initiator before the clock

Each request carries the script that started it, and each action the scripts it set
off. A window of time is used only when that chain is missing, and the line then
says the request is unattributed. Late requests are adopted by their action when the
next command runs, so the quiet window could go from 500 to 200 ms.

## Trust in a recipe comes from comparing

An HTTP 200 does not say that the right thing was written. Two browser runs with
different values show which bytes depend on the parameters. The comparison needs no
extra request, so it goes on for as long as the flow runs in the browser.

## Danger is what a control sends

Names fail in other languages and on icons. A flood presses a control it is not
sure about with the network cut and reads what it tried to send.

## Left out

- A dry run for any action (`click --dry`). `flow check` covers the saved ones.
- Firefox and WebKit. The guard and the attribution need CDP.

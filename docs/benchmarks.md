# Benchmarks

Memory is the total PSS of every process an app setup runs, read after 25 s idle, as the median of 3 samples over 2
runs. An app's main process includes its background daemon, where it has one.

## Desktop (x86_64, December 2026)

Nested labwc, fresh profiles, Electron 45.4 against WPE-Node.

| Setup                               | Electron                                                                       | WPE-Node                                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| One app (a task list with a daemon) | ~399 MB: main and daemon 199, renderer 87, GPU 66, zygote 26, network 22       | ~254 MB (-36%): main and daemon 134, web 97, host 14, network 9                                                                                 |
| Three apps, a host each             | ~981 MB: mains and daemons 534, GPU 156, renderers 183, zygotes 60, network 48 | ~734 MB (-25%)                                                                                                                                  |
| Three apps, one shared host daemon  |                                                                                | ~718 MB (-27%): one host of 20 MB instead of three of 13, and one network process of 12 MB instead of 27, with each app's data still kept apart |

The largest remaining cost is the apps' own Node processes and daemons (about 400 MB for three apps), which a platform's
app runner can cut by running trusted apps as worker threads.

Storage: an Electron app ships about 122 MB of its own runtime (about 610 MB for five). WPE-Node is one shared install:
the WPE WebKit closure is 335 MiB and the whole of `wpe-node`, Node included, 482 MiB.

## Google Glass (armv7l, December 2026)

PowerVR SGX540 through the device's own GL driver, WPE's DRM backend, 640×360. A full-screen shell page (clock, date,
status) in one app: ~156 MB in all, of which the web process is 66, Node 48, the host 24 and the network process 17.

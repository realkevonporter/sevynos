/* Tab process entry point. One process per tab (contract invariant
 * 2): the supervisor fork+execs itself with --tab-process, the child
 * owns exactly one WebKitWebView on a headless WPEDisplay, and a tab
 * crash is a supervisor-side `crashed` state, never a shell crash.
 *
 * fd 3 is the supervisor socketpair (SEQPACKET, see proto.h).
 * Commands in:  {"cmd":"navigate","url":…} {"cmd":"back"} …
 *               {"cmd":"find"|"reader"|"pwa-manifest","req":n,…}
 *               {"cmd":"resize","width":w,"height":h,"scale":s}
 *               {"cmd":"input","event":{…}} {"cmd":"release","seq":n}
 *               {"cmd":"permission",…} {"cmd":"close"}
 * Events out:   {"type":"ready"|"state","state":{TabState}}
 *               {"type":"history","url":…,"title":…}
 *               {"type":"tracker","host":…,"blocked":n}
 *               {"type":"download","download":{…,"_tab":id}}
 *               {"type":"permission-request","host":…,"permission":…}
 *               {"type":"response","req":n,"result":{…}|"error":…}
 *               {"type":"frame","seq":n,"kind":"dmabuf"|"shm",…}+fds
 */
#ifndef SEVYN_WEBD_TAB_H
#define SEVYN_WEBD_TAB_H

int tab_process_main(int argc, char **argv);

#endif

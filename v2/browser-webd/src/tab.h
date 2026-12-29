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
 *               {"cmd":"file-chooser-resolve","id":…,"files":[…]}
 *                 (empty files = cancel)
 * Events out:   {"type":"ready"|"state","state":{TabState}}
 *               {"type":"history","url":…,"title":…}
 *               {"type":"tracker","host":…,"blocked":n}
 *               {"type":"download","download":{…,"_tab":id}}
 *               {"type":"permission-request","host":…,"permission":…}
 *               {"type":"file-chooser-request","id":"fc-<pid>-<seq>",
 *                "host":…,"multiple":bool,"accept":[mime|".ext",…]}
 *               {"type":"event","event":"file-chooser-resolved",
 *                "id":…,"files":[…]} (resolve, cancel and the tab's
 *                5-minute auto-cancel all emit this)
 *               {"type":"response","req":n,"result":{…}|"error":…}
 *               {"type":"frame","seq":n,"kind":"dmabuf"|"shm",…}+fds
 */
#ifndef SEVYN_WEBD_TAB_H
#define SEVYN_WEBD_TAB_H

int tab_process_main(int argc, char **argv);

#endif

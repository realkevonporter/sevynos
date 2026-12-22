/* SevynOS v2 — sevyn-alsa-probe: one-shot snd_pcm_open check.
 *
 * Init runs this as root (audiod's identity, global
 * /etc/asound.conf) and as sevyn-web with the sandbox
 * ALSA_CONFIG_PATH (page audio), logging both to the audio/web
 * logs. The 2026-12-22 no-audio regression (#733: numeric
 * ipc_gid in the global config, which libasound rejects at
 * config-load) was invisible until every app went silent on the
 * GF65; this probe names the layer at boot instead: config
 * parse (EINVAL) vs absent hardware (ENODEV) vs permission
 * (EACCES) vs open-ok with the resolved card.
 *
 * Usage: sevyn-alsa-probe [device]   (default "default")
 * Exit 0 when the PCM opens, 1 otherwise. Never blocks: the
 * open is SND_PCM_NONBLOCK.
 */
#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <alsa/asoundlib.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

int main(int argc, char **argv) {
  const char *device = argc > 1 ? argv[1] : "default";
  const char *config = getenv("ALSA_CONFIG_PATH");
  gid_t groups[32];
  int ngroups = getgroups(32, groups);
  printf("alsa-probe: uid=%d gid=%d groups=", (int)getuid(), (int)getgid());
  for (int i = 0; i < ngroups; i++)
    printf("%s%d", i ? "," : "", (int)groups[i]);
  printf(" device=%s ALSA_CONFIG_PATH=%s\n", device,
         config ? config : "(unset, global config)");
  fflush(stdout);

  snd_pcm_t *pcm = NULL;
  int rc = snd_pcm_open(&pcm, device, SND_PCM_STREAM_PLAYBACK,
                        SND_PCM_NONBLOCK);
  if (rc < 0) {
    printf("alsa-probe: snd_pcm_open(%s) FAILED rc=%d (%s)\n", device, rc,
           snd_strerror(rc));
    return 1;
  }
  snd_pcm_info_t *info = NULL;
  snd_pcm_info_alloca(&info);
  if (snd_pcm_info(pcm, info) == 0) {
    char *card_name = NULL;
    int card = snd_pcm_info_get_card(info);
    if (card >= 0 && snd_card_get_name(card, &card_name) == 0 && card_name) {
      printf("alsa-probe: snd_pcm_open(%s) OK card %d: %s device %d: %s\n",
             device, card, card_name, snd_pcm_info_get_device(info),
             snd_pcm_info_get_name(info));
      free(card_name);
    } else {
      printf("alsa-probe: snd_pcm_open(%s) OK card %d device %d: %s\n",
             device, card, snd_pcm_info_get_device(info),
             snd_pcm_info_get_name(info));
    }
  } else {
    printf("alsa-probe: snd_pcm_open(%s) OK\n", device);
  }
  snd_pcm_close(pcm);
  return 0;
}

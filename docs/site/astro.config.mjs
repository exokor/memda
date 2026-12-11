import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://memda.sh',
  integrations: [
    starlight({
      title: 'Memda',
      description: 'Your personal digital twin — documentation',
      sidebar: [
        {
          label: 'Getting Started',
          items: [{ autogenerate: { directory: 'guides' } }],
        },
        {
          label: 'Reference',
          items: [
            { label: 'Skills', link: '/skills/' },
            { label: 'API', link: '/api/' },
          ],
        },
      ],
    }),
  ],
});

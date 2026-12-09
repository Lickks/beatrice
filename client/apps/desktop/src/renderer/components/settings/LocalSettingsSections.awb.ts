import type { ComponentProps, ComponentType } from 'react';
import { SoloImSection } from './SoloImSection';

export const VoiceInputSection: ComponentType<ComponentProps<typeof import('./VoiceInputSection').VoiceInputSection>> = () => null;
export const AgentResourceSection: ComponentType<ComponentProps<typeof import('./AgentResourceSection').AgentResourceSection>> = () => null;
export const GitSafetySection: ComponentType<ComponentProps<typeof import('./GitSafetySection').GitSafetySection>> = () => null;
export const ContactsSection: ComponentType<ComponentProps<typeof import('./contacts/ContactsSection').ContactsSection>> = () => null;
export const ImBotSection: ComponentType<ComponentProps<typeof import('./ImBotSection').ImBotSection>> = SoloImSection;

<?php

declare(strict_types=1);

namespace Drupal\inline_pdf\Plugin\Field\FieldFormatter;

use Drupal\Core\Field\Attribute\FieldFormatter;
use Drupal\Core\Field\FieldItemListInterface;
use Drupal\Core\Field\FormatterBase;
use Drupal\Core\Form\FormStateInterface;
use Drupal\Core\StringTranslation\TranslatableMarkup;
use Drupal\file\Entity\File;

/**
 * Рендерит PDF-файл инлайн: страницы в canvas + текстовый слой + тулбар.
 *
 * Не-PDF значения формат пропускает: поле может содержать смешанные файлы
 * (архив, DWG), и превращать их в просмотрщик нельзя.
 */
#[FieldFormatter(
  id: 'inline_pdf',
  label: new TranslatableMarkup('Inline PDF viewer (with toolbar)'),
  field_types: ['file'],
)]
class InlinePdfFormatter extends FormatterBase {

  /**
   * {@inheritdoc}
   */
  public static function defaultSettings(): array {
    return ['label' => ''] + parent::defaultSettings();
  }

  /**
   * {@inheritdoc}
   */
  public function settingsForm(array $form, FormStateInterface $form_state): array {
    $form['label'] = [
      '#type' => 'textfield',
      '#title' => $this->t('Caption above the viewer'),
      '#description' => $this->t('Leave empty to render the viewer without a caption.'),
      '#default_value' => $this->getSetting('label'),
    ];
    return $form;
  }

  /**
   * {@inheritdoc}
   */
  public function settingsSummary(): array {
    $label = (string) $this->getSetting('label');
    return [
      $label === ''
        ? $this->t('No caption')
        : $this->t('Caption: @label', ['@label' => $label]),
    ];
  }

  /**
   * {@inheritdoc}
   */
  public function viewElements(FieldItemListInterface $items, $langcode): array {
    $elements = [];

    foreach ($items as $delta => $item) {
      $file = $item->entity;
      if (!$file instanceof File) {
        continue;
      }
      // Только PDF: mime надёжнее расширения, но и оно бывает единственным
      // сигналом на файлах, загруженных внешними импортами.
      $is_pdf = $file->getMimeType() === 'application/pdf'
        || str_ends_with(mb_strtolower($file->getFilename()), '.pdf');
      if (!$is_pdf) {
        continue;
      }

      $elements[$delta] = [
        '#theme' => 'inline_pdf',
        '#url' => $file->createFileUrl(),
        '#label' => $this->getSetting('label'),
        '#attached' => ['library' => ['inline_pdf/viewer']],
        '#cache' => ['tags' => $file->getCacheTags()],
      ];
    }

    return $elements;
  }

}
